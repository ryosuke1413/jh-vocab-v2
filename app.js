/* jh-vocab-v2
 * Fixes:
 * - type10: prevent double-advance (was skipping every other question -> looked like 5 questions)
 * - mix10 verb-form: hide base word in prompt/sub (avoid giving away when base is asked)
 * - typing acceptance: allow multiple acceptable answers (past==pp etc.)
 * - UI: light theme + mobile-friendly
 * - rank promotion animation toast
 */

const $ = (id) => document.getElementById(id);

const STORAGE_KEY = "jh_vocab_v2_state";
const ROLLING_N = 50;
const MIN_HISTORY_FOR_RANK = 30;
const PROMOTE_ACC = 0.85;
const DEMOTE_ACC = 0.70;

const state = {
  words: [],
  byLevel: {1:[],2:[],3:[]},
  byLevelSeries: {1:new Map(),2:new Map(),3:new Map()},
  verbCandidates: {1:[],2:[],3:[]},
  session: null,
  profile: loadProfile(),
};

function loadProfile(){
  try{
    const raw = localStorage.getItem(STORAGE_KEY);
    if(!raw) return { rank: 1, rolling: [] };
    const p = JSON.parse(raw);
    if(!p || typeof p.rank !== "number" || !Array.isArray(p.rolling)) throw 0;
    p.rank = Math.min(3, Math.max(1, p.rank|0));
    p.rolling = p.rolling.map(Boolean).slice(-ROLLING_N);
    return p;
  }catch{
    return { rank: 1, rolling: [] };
  }
}
function saveProfile(){
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.profile));
}
function resetProfile(){
  localStorage.removeItem(STORAGE_KEY);
  state.profile = { rank: 1, rolling: [] };
  refreshHeader();
}

function rollingAccuracy(){
  const arr = state.profile.rolling;
  if(arr.length === 0) return null;
  const ok = arr.filter(Boolean).length;
  return ok / arr.length;
}

function refreshHeader(){
  $("rankText").textContent = String(state.profile.rank);
  const acc = rollingAccuracy();
  $("accText").textContent = acc === null ? "--%" : Math.round(acc*100) + "%";
  $("levelSel").value = String(state.profile.rank);
}

function normalize(s){
  return String(s ?? "").trim().toLowerCase();
}
function shuffle(arr){
  for(let i=arr.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [arr[i],arr[j]]=[arr[j],arr[i]];
  }
  return arr;
}
function sample(arr){
  return arr[Math.floor(Math.random()*arr.length)];
}

async function loadWords(){
  const res = await fetch("words.json", {cache:"no-cache"});
  if(!res.ok) throw new Error("words.json を読み込めませんでした");
  const data = await res.json();

  // Support both:
  // 1) New format: array
  // 2) Old format: { levels:[{id,name,words:[{en,ja,forms?}]}] }
  let words;
  if(Array.isArray(data)){
    words = data;
  }else if(data && Array.isArray(data.levels)){
    // Convert old -> new
    const mapLevel = (id) => id?.includes("easy") ? 1 : id?.includes("normal") ? 2 : 3;
    words = data.levels.flatMap(l =>
      (l.words || []).map(w => ({
        en: w.en,
        ja: w.ja,
        level: mapLevel(l.id),
        series: w.series || l.name || l.id || "名詞/その他",
        forms: w.forms
      }))
    );
  }else{
    throw new Error("words.json の形式が不正です（配列ではありません）");
  }

  const cleaned = [];
  for(const w of words){
    if(!w || typeof w.en !== "string" || typeof w.ja !== "string") continue;
    const level = Number(w.level);
    if(!(level===1||level===2||level===3)) continue;
    const series = typeof w.series === "string" ? w.series : "名詞/その他";
    const entry = { en: w.en, ja: w.ja, level, series };

    if(w.forms && typeof w.forms.base==="string" && typeof w.forms.past==="string" && typeof w.forms.pp==="string"){
      entry.forms = { base: w.forms.base, past: w.forms.past, pp: w.forms.pp };
    }
    cleaned.push(entry);
  }

  state.words = cleaned;
  state.byLevel = {1:[],2:[],3:[]};
  state.byLevelSeries = {1:new Map(),2:new Map(),3:new Map()};
  state.verbCandidates = {1:[],2:[],3:[]};

  for(const w of cleaned){
    state.byLevel[w.level].push(w);

    const map = state.byLevelSeries[w.level];
    if(!map.has(w.series)) map.set(w.series, []);
    map.get(w.series).push(w);

    if(w.forms) state.verbCandidates[w.level].push(w);
  }

  refreshHeader();
}

function show(id){
  $("home").classList.add("hidden");
  $("quiz").classList.add("hidden");
  $("result").classList.add("hidden");
  $(id).classList.remove("hidden");
}

function setQuizMeta(){
  const s = state.session;
  $("modeText").textContent = s.mode;
  $("levelText").textContent = "Lv" + s.level;
  $("progText").textContent = `${s.index+1} / ${s.total}`;
  $("scoreText").textContent = String(s.correct);
}

function setPrompt(main, sub=""){
  $("promptMain").textContent = main;
  $("promptSub").textContent = sub || " ";
}

function clearInteraction(){
  $("mcArea").innerHTML = "";
  $("mcArea").classList.add("hidden");
  $("typeArea").classList.add("hidden");
  $("feedback").classList.add("hidden");
  $("nextBtn").classList.add("hidden");
  $("typeInput").value = "";
  $("typeInput").disabled = false;

  // clear pending auto-next to avoid double advance
  if(state.session && state.session.pendingAutoNext){
    clearTimeout(state.session.pendingAutoNext);
    state.session.pendingAutoNext = null;
  }
}

function showFeedback(isCorrect, big, small){
  const fb = $("feedback");
  fb.classList.remove("hidden","good","bad");
  fb.classList.add(isCorrect ? "good" : "bad");
  fb.innerHTML = `<div class="big">${escapeHtml(big)}</div><div class="small">${escapeHtml(small)}</div>`;
}

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, (m)=>({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
  }[m]));
}

function renderChoices(options, correctIndex, onPick){
  const area = $("mcArea");
  area.classList.remove("hidden");
  area.innerHTML = "";
  options.forEach((opt, i)=>{
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "choice";
    btn.textContent = opt;
    btn.onclick = ()=>{
      if(state.session.answered) return;
      state.session.answered = true;
      [...area.querySelectorAll("button")].forEach(b=>b.disabled=true);
      btn.classList.add(i===correctIndex ? "correct":"wrong");
      if(i!==correctIndex){
        area.querySelectorAll("button")[correctIndex].classList.add("correct");
      }
      onPick(i===correctIndex, opt);
    };
    area.appendChild(btn);
  });
}

function pushRolling(isCorrect){
  state.profile.rolling.push(Boolean(isCorrect));
  if(state.profile.rolling.length > ROLLING_N){
    state.profile.rolling = state.profile.rolling.slice(-ROLLING_N);
  }
  saveProfile();
  refreshHeader();
}

function showRankToast(newRank){
  const toast = $("rankToast");
  $("rankToastSmall").textContent = `ランク ${newRank}`;
  toast.classList.remove("hidden");
  // hide after 2.2s
  setTimeout(()=>toast.classList.add("hidden"), 2200);
}

function applyRankRule(){
  const acc = rollingAccuracy();
  const n = state.profile.rolling.length;
  if(acc === null || n < MIN_HISTORY_FOR_RANK){
    return { changed:false, promoted:false, note:`履歴 ${n}問（判定は${MIN_HISTORY_FOR_RANK}問以上）` };
  }

  const before = state.profile.rank;
  let after = before;

  if(acc >= PROMOTE_ACC) after = Math.min(3, before + 1);
  else if(acc < DEMOTE_ACC) after = Math.max(1, before - 1);

  state.profile.rank = after;
  saveProfile();
  refreshHeader();

  if(after > before){
    showRankToast(after);
    return { changed:true, promoted:true, note:`正答率 ${Math.round(acc*100)}% で昇格` };
  }
  if(after < before) return { changed:true, promoted:false, note:`正答率 ${Math.round(acc*100)}% で降格` };
  return { changed:false, promoted:false, note:`正答率 ${Math.round(acc*100)}%（維持）` };
}

function startSession(){
  const level = Number($("levelSel").value);
  const dir = $("dirSel").value; // ja2en / en2ja
  const mode = $("modeSel").value; // mc10/type10/mix10

  const total = 10;
  const plan = [];

  if(mode === "mix10"){
    for(let i=0;i<5;i++) plan.push({kind:"verbForm"});
    for(let i=0;i<5;i++) plan.push({kind:"seriesJa2En"});
    shuffle(plan);
  }else{
    for(let i=0;i<10;i++) plan.push({kind: mode==="mc10" ? "mc" : "type"});
  }

  state.session = {
    level, dir, mode,
    total,
    index: 0,
    correct: 0,
    plan,
    history: [],
    current: null,
    answered: false,
    pendingAutoNext: null,
  };

  show("quiz");
  nextQuestion();
}

function pickWord(level){
  const list = state.byLevel[level];
  return sample(list);
}

function pickDistractors(level, correctWord, count, field){
  const list = state.byLevel[level];
  const used = new Set([normalize(correctWord[field])]);
  const out = [];
  let guard = 0;
  while(out.length < count && guard++ < 4000){
    const w = sample(list);
    const v = normalize(w[field]);
    if(!v || used.has(v)) continue;
    used.add(v);
    out.push(w[field]);
  }
  return out;
}

function makeMCQuestion(level, dir){
  const w = pickWord(level);
  if(dir==="ja2en"){
    const correct = w.en;
    const wrongs = pickDistractors(level, w, 3, "en");
    const options = shuffle([correct, ...wrongs]);
    return {
      kind:"mc",
      promptMain: w.ja,
      promptSub: "日本語 → 英語（4択）",
      options,
      correctIndex: options.indexOf(correct),
      correctAnswer: correct,
      acceptAnswers: [correct],
      meta: { en:w.en, ja:w.ja, series:w.series }
    };
  }else{
    const correct = w.ja;
    const wrongs = pickDistractors(level, w, 3, "ja");
    const options = shuffle([correct, ...wrongs]);
    return {
      kind:"mc",
      promptMain: w.en,
      promptSub: "英語 → 日本語（4択）",
      options,
      correctIndex: options.indexOf(correct),
      correctAnswer: correct,
      acceptAnswers: [correct],
      meta: { en:w.en, ja:w.ja, series:w.series }
    };
  }
}

function makeTypeQuestion(level, dir){
  const w = pickWord(level);
  if(dir==="ja2en"){
    // If the correct answer happens to be a verb form (future feature), acceptAnswers can be extended.
    return {
      kind:"type",
      promptMain: w.ja,
      promptSub: "日本語 → 英語（打ち込み）",
      correctAnswer: w.en,
      acceptAnswers: [w.en],
      meta: { en:w.en, ja:w.ja, series:w.series, forms:w.forms || null }
    };
  }else{
    return {
      kind:"type",
      promptMain: w.en,
      promptSub: "英語 → 日本語（打ち込み）",
      correctAnswer: w.ja,
      acceptAnswers: [w.ja],
      meta: { en:w.en, ja:w.ja, series:w.series, forms:w.forms || null }
    };
  }
}

function makeVerbFormQuestion(level){
  const candidates = state.verbCandidates[level];
  if(candidates.length < 10){
    return makeMCQuestion(level, "ja2en");
  }
  const w = sample(candidates);
  const keys = ["base","past","pp"];
  const key = sample(keys);
  const shown = w.forms[key];
  const labels = { base:"現在形", past:"過去形", pp:"過去分詞" };
  const options = shuffle(keys.map(k=>labels[k]));
  const correctLabel = labels[key];

  return {
    kind:"verbForm",
    promptMain: `「${shown}」はどの形？`,
    // IMPORTANT: do NOT show base word here (it gives away when base is asked)
    promptSub: "動詞の形当て（4択）",
    options,
    correctIndex: options.indexOf(correctLabel),
    correctAnswer: correctLabel,
    acceptAnswers: [correctLabel],
    meta: { ja:w.ja, forms:w.forms, asked:key }
  };
}

function makeSeriesJa2EnQuestion(level){
  const map = state.byLevelSeries[level];
  const seriesList = [...map.entries()].filter(([_,arr])=>arr.length>=8);
  if(seriesList.length===0){
    return makeMCQuestion(level, "ja2en");
  }
  const [seriesName, arr] = sample(seriesList);
  const w = sample(arr);
  const correct = w.en;

  const all = state.byLevel[level];
  const used = new Set([normalize(correct)]);
  const wrongs = [];
  let guard=0;

  while(wrongs.length<3 && guard++<6000){
    const cand = sample(all);
    if(cand.series === seriesName) continue;
    const v = normalize(cand.en);
    if(!v || used.has(v)) continue;
    used.add(v);
    wrongs.push(cand.en);
  }
  while(wrongs.length<3 && guard++<8000){
    const cand = sample(all);
    const v = normalize(cand.en);
    if(!v || used.has(v)) continue;
    used.add(v);
    wrongs.push(cand.en);
  }

  const options = shuffle([correct, ...wrongs]);
  return {
    kind:"seriesJa2En",
    promptMain: `【${seriesName}】「${w.ja}」は英語で？`,
    promptSub: "系列（日→英 4択）",
    options,
    correctIndex: options.indexOf(correct),
    correctAnswer: correct,
    acceptAnswers: [correct],
    meta: { en:w.en, ja:w.ja, series:seriesName }
  };
}

function nextQuestion(){
  const s = state.session;
  clearInteraction();

  if(s.index >= s.total){
    finishSession();
    return;
  }

  s.answered = false;
  setQuizMeta();

  const task = s.plan[s.index];
  let q;
  if(task.kind==="mc") q = makeMCQuestion(s.level, s.dir);
  else if(task.kind==="type") q = makeTypeQuestion(s.level, s.dir);
  else if(task.kind==="verbForm") q = makeVerbFormQuestion(s.level);
  else if(task.kind==="seriesJa2En") q = makeSeriesJa2EnQuestion(s.level);
  else q = makeMCQuestion(s.level, s.dir);

  s.current = q;

  setPrompt(q.promptMain, q.promptSub);

  if(q.kind==="mc" || q.kind==="verbForm" || q.kind==="seriesJa2En"){
    renderChoices(q.options, q.correctIndex, (isCorrect, yourAnswer)=>{
      onAnswered(isCorrect, yourAnswer);
    });
  }else{
    $("typeArea").classList.remove("hidden");
    $("typeInput").focus();
  }
}

function isAcceptedAnswer(your, acceptAnswers){
  const y = normalize(your);
  for(const a of (acceptAnswers || [])){
    if(normalize(a) === y) return true;
  }
  return false;
}

function onAnswered(isCorrect, yourAnswer){
  const s = state.session;
  const q = s.current;

  if(isCorrect) s.correct += 1;
  setQuizMeta();
  pushRolling(isCorrect);

  const right = q.correctAnswer;
  if(isCorrect){
    showFeedback(true, "正解！", `答え：${right}`);
  }else{
    showFeedback(false, "不正解", `答え：${right}`);
  }

  s.history.push({
    kind: q.kind,
    promptMain: q.promptMain,
    promptSub: q.promptSub,
    meta: q.meta,
    correct: isCorrect,
    correctAnswer: right,
    yourAnswer: yourAnswer ?? null
  });

  $("nextBtn").classList.remove("hidden");
}

function finishSession(){
  const rankInfo = applyRankRule();

  show("result");
  const s = state.session;
  $("resultScore").textContent = `${s.correct} / ${s.total}`;
  $("resultAcc").textContent = `正答率 ${Math.round((s.correct/s.total)*100)}%`;

  $("rankAfter").textContent = `ランク ${state.profile.rank}`;
  $("rankNote").textContent = rankInfo.note;

  const list = $("reviewList");
  list.innerHTML = "";
  for(const h of s.history){
    const div = document.createElement("div");
    div.className = "revItem";
    const tag = h.correct ? "✅" : "❌";
    const meta = h.meta || {};
    let extra = "";

    if(h.kind==="verbForm" && meta.forms){
      // still show in review (OK)
      extra = `（base: ${meta.forms.base}, past: ${meta.forms.past}, pp: ${meta.forms.pp}）`;
    }else{
      extra = `（${meta.en ?? ""} / ${meta.ja ?? ""} / ${meta.series ?? ""}）`;
    }

    div.innerHTML = `<b>${tag} ${escapeHtml(h.promptMain)}</b><div class="small">${escapeHtml("答え： " + h.correctAnswer + " " + extra)}</div>`;
    list.appendChild(div);
  }
}

function wire(){
  $("startBtn").onclick = startSession;
  $("quitBtn").onclick = ()=>{ show("home"); };
  $("backHomeBtn").onclick = ()=>{ show("home"); };
  $("retryBtn").onclick = ()=>{ startSession(); };

  $("nextBtn").onclick = ()=>{
    const s = state.session;
    if(!s) return;
    // prevent double-advance: disable immediately and clear any pending auto-next
    $("nextBtn").disabled = true;
    if(s.pendingAutoNext){
      clearTimeout(s.pendingAutoNext);
      s.pendingAutoNext = null;
    }
    s.index += 1;
    nextQuestion();
    // re-enable later for next question
    setTimeout(()=>{ $("nextBtn").disabled = false; }, 50);
  };

  $("typeArea").addEventListener("submit", (ev)=>{
    ev.preventDefault();
    const s = state.session;
    const q = s.current;
    if(!s || !q) return;
    if(s.answered) return; // prevent double submit
    s.answered = true;

    const inp = $("typeInput");
    const your = inp.value.trim();
    inp.disabled = true;

    // acceptance: multiple acceptable answers
    let acceptAnswers = q.acceptAnswers || [q.correctAnswer];

    // Special: if this question is (future) verb-form typing and past==pp, accept either
    // (safe no-op for current question sets)
    if(q.meta && q.meta.forms && q.meta.forms.past && q.meta.forms.pp && normalize(q.meta.forms.past) === normalize(q.meta.forms.pp)){
      // if correct is past or pp, allow both
      const ca = normalize(q.correctAnswer);
      if(ca === normalize(q.meta.forms.past) || ca === normalize(q.meta.forms.pp)){
        acceptAnswers = Array.from(new Set([...acceptAnswers, q.meta.forms.past, q.meta.forms.pp]));
      }
    }

    const correct = isAcceptedAnswer(your, acceptAnswers);
    onAnswered(correct, your || "（未入力）");

    // auto-next (but prevent skipping: next click clears this timer)
    s.pendingAutoNext = setTimeout(()=>{
      s.pendingAutoNext = null;
      // if already moved to result, stop
      if(!$("result").classList.contains("hidden")) return;
      // user might have tapped next; don't double
      if(s.index >= s.total) return;
      $("nextBtn").click();
    }, 900);
  });

  $("resetBtn").onclick = ()=>{
    if(confirm("学習履歴（ランク・正答率履歴）をリセットします。よろしいですか？")){
      resetProfile();
      alert("リセットしました");
    }
  };

  refreshHeader();
}

(async function main(){
  try{
    wire();
    await loadWords();
    show("home");
  }catch(e){
    console.error(e);
    alert(String(e?.message || e));
  }
})();
