import {
  DrawingUtils,
  FilesetResolver,
  HandLandmarker,
} from "@mediapipe/tasks-vision";

const asset = (filename) => `${import.meta.env.BASE_URL}${filename}`;

const CONFIG = {
  foldAngleThreshold: 138,
  thumbThresholdOffset: 8,
  foldConfirmFrames: 5,
  openConfirmFrames: 4,
  readyHoldMs: 700,
  endingHoldMs: 800,

  loveCombo: {
    sequence: ["l", "o", "v", "e"],
    maxTotalMs: 800,
    soundName: "love",
  },

  mediaPipe: {
    wasmPath:
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/wasm",
    modelPath:
      "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
  },
};

/*
 * 왼손: i, l, o, v, e  → "I LOVE"
 * 오른손: you, [이름1], [이름2], so, much → "YOU (이름) SO MUCH"
 *
 * 이름 두 조각은 받는 사람 이름을 입력받아 실행 중에 채워진다.
 * name1 / name2 는 실제 발음 텍스트가 아니라, 오디오 큐에서 쓰는 식별자다.
 */
const WORDS = {
  left: ["i", "l", "o", "v", "e"],
  right: ["you", "name1", "name2", "so", "much"],
};

// 화면에 손가락 위에 표시할 글자 (오디오 키와 다를 수 있음, 이름 부분은 실제 글자로 표시)
const DISPLAY_WORDS = {
  left: ["i", "l", "o", "v", "e"],
  right: ["u", "?", "?", "so", "much"],
};

// 미리 녹음된 고정 단어 (이름과 무관하게 항상 동일)
const SOUND_FILES = {
  i: "i.m4a",
  l: "l.m4a",
  o: "o.m4a",
  v: "v.m4a",
  e: "e.m4a",
  you: "you.m4a",
  so: "so.m4a",
  much: "much.m4a",
  love: "love.m4a",
};

const FINGERTIP_INDEXES = [4, 8, 12, 16, 20];

const FINGER_ANGLE_POINTS = [
  [1, 2, 4],
  [5, 6, 8],
  [9, 10, 12],
  [13, 14, 16],
  [17, 18, 20],
];

const elements = {
  video: document.querySelector("#webcam"),
  canvas: document.querySelector("#outputCanvas"),

  setupScreen: document.querySelector("#setupScreen"),
  setupForm: document.querySelector("#setupForm"),
  recipientNameInput: document.querySelector("#recipientNameInput"),
  senderNameInput: document.querySelector("#senderNameInput"),
  backgroundInput: document.querySelector("#backgroundInput"),
  startButton: document.querySelector("#startButton"),
  status: document.querySelector("#status"),

  stage: document.querySelector("#stage"),
  cameraContainer: document.querySelector("#cameraContainer"),
  guide: document.querySelector("#guide"),
  ending: document.querySelector("#ending"),
  endingMessage: document.querySelector("#endingMessage"),

  helpButton: document.querySelector("#helpButton"),
  helpModal: document.querySelector("#helpModal"),
  helpBackdrop: document.querySelector("#helpBackdrop"),
  helpCloseButton: document.querySelector("#helpCloseButton"),
  helpConfirmButton: document.querySelector("#helpConfirmButton"),
  helpEndingLine: document.querySelector("#helpEndingLine"),
  backgroundThumb: document.querySelector("#backgroundThumb"),
  backgroundFileName: document.querySelector("#backgroundFileName"),
};

const context = elements.canvas.getContext("2d");

// 기본 배경은 style.css의 그라디언트를 사용한다.
// 사용자가 배경 이미지를 고르면 initializeBackgroundPicker()에서 덮어쓴다.

function createFingerMatrix(value = false) {
  return {
    left: Array(5).fill(value),
    right: Array(5).fill(value),
  };
}

function createCounterMatrix() {
  return {
    left: Array(5).fill(0),
    right: Array(5).fill(0),
  };
}

const appState = {
  handLandmarker: null,
  webcamRunning: false,
  lastVideoTime: -1,
  animationFrameId: null,

  inputEnabled: false,
  readyStartedAt: null,

  endingStarted: false,
  allFoldedStartedAt: null,

  experiencedWords: new Set(),

  stableFoldedStates: createFingerMatrix(false),
  foldFrameCounts: createCounterMatrix(),
  openFrameCounts: createCounterMatrix(),

  recipientName: "",
  senderName: "",
};

/* --------------------------------------------------------------- */
/* 이름 → 오디오/화면 텍스트 변환                                  */
/* --------------------------------------------------------------- */

// 이름을 세 조각으로 나눈다. (오른손 엄지/검지/중지에 배치)
function splitNameIntoChunks(rawName) {
  const name = rawName.trim();

  if (!name) {
    return ["", ""];
  }

  const characters = Array.from(name);

  // 한글은 글자 하나가 곧 음절이라 글자 수로 나눈다.
  if (/[가-힣]/.test(name)) {
    if (characters.length === 1) {
      return [name, name];
    }

    const midpoint = Math.ceil(characters.length / 2);

    return [
      characters.slice(0, midpoint).join(""),
      characters.slice(midpoint).join(""),
    ];
  }

  // 알파벳은 글자가 음절이 아니라서, 마지막 모음 앞의 자음에서 끊는다.
  // 예: Byeongsu → Byeong / su,  Hamin → Ha / min
  const vowelGroupStarts = [];

  for (let i = 0; i < characters.length; i += 1) {
    const isVowel = /[aeiou]/i.test(characters[i]);
    const prevIsVowel = i > 0 && /[aeiou]/i.test(characters[i - 1]);

    if (isVowel && !prevIsVowel) {
      vowelGroupStarts.push(i);
    }
  }

  // 모음 덩어리가 하나뿐이면 1음절이라 나눌 수 없다.
  if (vowelGroupStarts.length < 2) {
    return [name, name];
  }

  const lastVowelStart = vowelGroupStarts[vowelGroupStarts.length - 1];
  const splitAt = Math.max(1, lastVowelStart - 1);

  return [
    characters.slice(0, splitAt).join(""),
    characters.slice(splitAt).join(""),
  ];
}

/*
 * 한글을 영어 발음 표기로 바꾼다.
 *
 * 고정 단어 9개는 영어 목소리로 녹음돼 있는데, 이름만 한국어 음성으로 읽으면
 * 중간에 다른 사람 목소리가 끼어든 것처럼 들린다.
 * 그래서 한글을 영어 목소리가 읽을 수 있는 철자로 바꿔서 톤을 통일한다.
 *
 * 예: 병수 → byuhng / soo,  하윤 → hah / yoon
 */
const HANGUL_BASE = 0xac00;

const INITIAL_SOUNDS = [
  "g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s",
  "ss", "", "j", "jj", "ch", "k", "t", "p", "h",
];

const MEDIAL_SOUNDS = [
  "ah", "eh", "yah", "yeh", "uh", "eh", "yuh", "yeh", "oh", "wah",
  "weh", "weh", "yoh", "oo", "wuh", "weh", "wee", "yoo", "uh", "ee",
  "ee",
];

const FINAL_SOUNDS = [
  "", "k", "k", "k", "n", "n", "n", "t", "l", "k",
  "m", "l", "l", "l", "p", "l", "m", "p", "p", "t",
  "t", "ng", "t", "t", "k", "t", "p", "t",
];

// 음절끼리는 띄어 쓴다. 붙여 쓰면 영어 목소리가 "chwehhah"(최하)처럼
// 한 단어로 읽어서 발음이 뭉개지기 때문이다.
function romanizeKorean(text) {
  const parts = [];
  let plain = "";

  for (const character of Array.from(text)) {
    const code = character.charCodeAt(0) - HANGUL_BASE;

    // 완성형 한글이 아니면 그대로 둔다 (영문 이름 등).
    if (code < 0 || code > 11171) {
      plain += character;
      continue;
    }

    if (plain) {
      parts.push(plain);
      plain = "";
    }

    const initialIndex = Math.floor(code / (21 * 28));
    const medialIndex = Math.floor((code % (21 * 28)) / 28);
    const finalIndex = code % 28;

    parts.push(
      INITIAL_SOUNDS[initialIndex] +
        MEDIAL_SOUNDS[medialIndex] +
        FINAL_SOUNDS[finalIndex],
    );
  }

  if (plain) {
    parts.push(plain);
  }

  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function applyRecipientName(rawName) {
  const name = rawName.trim();
  const [chunk1, chunk2] = splitNameIntoChunks(name);

  appState.recipientName = name;

  WORDS.right = ["you", "name1", "name2", "so", "much"];

  // 화면에는 입력한 그대로(한글이면 한글) 보여준다.
  DISPLAY_WORDS.right = ["u", chunk1 || "?", chunk2 || "?", "so", "much"];

  // 소리는 나머지 단어들과 같은 영어 목소리로 통일한다.
  audioManager.setTtsEntry("name1", romanizeKorean(chunk1), "en-US");
  audioManager.setTtsEntry("name2", romanizeKorean(chunk2), "en-US");
}

function buildEndingMessage() {
  const recipient = appState.recipientName || "그대";
  const sender = appState.senderName.trim();

  if (sender) {
    return `from ${sender} to ${recipient} ◜ᴗ◝ .`;
  }

  return `for ${recipient} ◜ᴗ◝ .`;
}

/* --------------------------------------------------------------- */
/* AudioManager (미리 녹음된 파일 + TTS 둘 다 재생 가능)            */
/* --------------------------------------------------------------- */

class AudioManager {
  constructor(files) {
    this.files = files;

    this.context = null;
    this.buffers = new Map();
    this.loadingPromises = new Map();

    this.ttsEntries = new Map(); // name -> { text, lang }

    this.queue = [];
    this.currentSource = null;
    this.currentUtterance = null;

    this.isPlaying = false;
    this.unlocked = false;
    this.ttsReady = false;

    // 크롬은 목소리 목록을 비동기로 불러와서, 처음 getVoices()를 부르면
    // 빈 목록이 온다. 그때 이름을 읽으면 고른 목소리(Samantha 등) 대신
    // 기본 목소리가 나온다. 미리 한 번 불러서 목록을 받아 둔다.
    this.voices = [];
    this.refreshVoices();

    if (window.speechSynthesis) {
      window.speechSynthesis.addEventListener?.("voiceschanged", () =>
        this.refreshVoices(),
      );
    }
  }

  refreshVoices() {
    try {
      const voices = window.speechSynthesis?.getVoices() || [];

      if (voices.length > 0) {
        this.voices = voices;
      }
    } catch {
      // 목소리 목록을 못 읽어도 lang 설정으로 읽는다.
    }
  }

  setTtsEntry(name, text, lang) {
    this.ttsEntries.set(name, { text, lang });
  }

  hasWord(name) {
    return Boolean(this.files[name]) || this.ttsEntries.has(name);
  }

  getContext() {
    if (this.context) {
      return this.context;
    }

    const AudioContextClass =
      window.AudioContext || window.webkitAudioContext;

    if (!AudioContextClass) {
      return null;
    }

    this.context = new AudioContextClass();

    return this.context;
  }

  async unlock() {
    if (this.unlocked) {
      return true;
    }

    const audioContext = this.getContext();

    if (!audioContext) {
      return false;
    }

    try {
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }

      this.unlocked = audioContext.state === "running";

      if (this.unlocked) {
        // 소리는 재생하지 않고 파일 데이터만 미리 불러온다.
        void this.preloadAll();
      }

      this.unlockTts();

      return this.unlocked;
    } catch (error) {
      console.warn("음성 시스템 활성화 실패:", error);
      return false;
    }
  }

  // iOS Safari 등은 사용자 제스처 안에서 한 번은 speak()를 호출해야
  // 이후 재생이 막히지 않는다.
  unlockTts() {
    if (this.ttsReady || !window.speechSynthesis) {
      return;
    }

    try {
      const warmup = new SpeechSynthesisUtterance("");
      warmup.volume = 0;
      window.speechSynthesis.speak(warmup);
      window.speechSynthesis.cancel();
      this.ttsReady = true;
    } catch (error) {
      console.warn("TTS 활성화 실패:", error);
    }
  }

  async preloadAll() {
    await Promise.allSettled(
      Object.keys(this.files).map((name) => this.load(name)),
    );
  }

  async load(name) {
    if (this.buffers.has(name)) {
      return this.buffers.get(name);
    }

    if (this.loadingPromises.has(name)) {
      return this.loadingPromises.get(name);
    }

    const filename = this.files[name];
    const audioContext = this.getContext();

    if (!filename || !audioContext) {
      return null;
    }

    const loadingPromise = fetch(asset(filename), { cache: "force-cache" })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`${filename}: ${response.status}`);
        }

        return response.arrayBuffer();
      })
      .then((arrayBuffer) => audioContext.decodeAudioData(arrayBuffer))
      .then((buffer) => {
        this.buffers.set(name, buffer);
        this.loadingPromises.delete(name);
        return buffer;
      })
      .catch((error) => {
        this.loadingPromises.delete(name);
        console.error(`${name} 음성 준비 실패:`, error);
        return null;
      });

    this.loadingPromises.set(name, loadingPromise);

    return loadingPromise;
  }

  enqueue(name) {
    if (!this.unlocked || !this.hasWord(name)) {
      return;
    }

    // 같은 음성이 대기열 끝에 이미 있으면 중복 추가하지 않는다.
    if (this.queue[this.queue.length - 1] === name) {
      return;
    }

    this.queue.push(name);
    void this.drainQueue();
  }

  playPriority(name) {
    if (!this.unlocked || !this.hasWord(name)) {
      return;
    }

    this.clear({ stopCurrent: true });
    this.queue.push(name);
    void this.drainQueue();
  }

  clear({ stopCurrent = false } = {}) {
    this.queue = [];

    if (stopCurrent) {
      this.stopCurrent();
    }
  }

  stopCurrent() {
    if (this.currentSource) {
      const source = this.currentSource;
      this.currentSource = null;

      try {
        source.onended = null;
        source.stop();
      } catch {
        // 이미 종료된 경우
      }

      try {
        source.disconnect();
      } catch {
        // 이미 해제된 경우
      }
    }

    if (this.currentUtterance) {
      this.currentUtterance = null;

      try {
        window.speechSynthesis?.cancel();
      } catch {
        // 무시
      }
    }

    this.isPlaying = false;
  }

  async drainQueue() {
    if (this.isPlaying || this.queue.length === 0) {
      return;
    }

    const name = this.queue.shift();

    if (this.files[name]) {
      await this.playBuffer(name);
      return;
    }

    if (this.ttsEntries.has(name)) {
      await this.playTts(name);
      return;
    }

    void this.drainQueue();
  }

  async playBuffer(name) {
    const audioContext = this.getContext();

    if (!audioContext) {
      this.queue = [];
      return;
    }

    try {
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }

      const buffer = await this.load(name);

      if (!buffer) {
        void this.drainQueue();
        return;
      }

      if (this.isPlaying) {
        this.queue.unshift(name);
        return;
      }

      const source = audioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(audioContext.destination);

      this.currentSource = source;
      this.isPlaying = true;

      source.onended = () => {
        if (this.currentSource === source) {
          this.currentSource = null;
          this.isPlaying = false;
        }

        try {
          source.disconnect();
        } catch {
          // 이미 해제된 경우
        }

        void this.drainQueue();
      };

      source.start(0);
    } catch (error) {
      this.currentSource = null;
      this.isPlaying = false;
      console.error(`${name} 음성 재생 실패:`, error);
      void this.drainQueue();
    }
  }

pickVoiceForLang(lang) {
    if (!window.speechSynthesis) {
      return null;
    }

    this.refreshVoices();

    const voices = this.voices;
    const shortLang = lang.split("-")[0];

    // 듣기 좋은 목소리를 우선 고른다 (설치돼 있으면 이 순서대로 선택)
    const preferredNames =
      shortLang === "ko"
        ? ["Yuna", "Sora", "Suhyun"]
        : ["Samantha", "Ava", "Allison", "Susan", "Karen", "Moira"];

    for (const name of preferredNames) {
      const match = voices.find(
        (voice) => voice.name?.includes(name) && voice.lang?.startsWith(shortLang),
      );

      if (match) {
        return match;
      }
    }

    return (
      voices.find((voice) => voice.lang === lang) ||
      voices.find((voice) => voice.lang?.startsWith(shortLang)) ||
      null
    );
  }

  playTts(name) {
    return new Promise((resolve) => {
      const entry = this.ttsEntries.get(name);

      if (!entry || !entry.text || !window.speechSynthesis) {
        void this.drainQueue();
        resolve();
        return;
      }

      const utterance = new SpeechSynthesisUtterance(entry.text);
      utterance.lang = entry.lang;
      utterance.rate = 0.95;

      const voice = this.pickVoiceForLang(entry.lang);
      if (voice) {
        utterance.voice = voice;
      }

      this.currentUtterance = utterance;
      this.isPlaying = true;

      let done = false;
      let watchdog = null;

      // onend와 onerror가 둘 다 오거나 cancel() 뒤에 늦게 와도 한 번만 처리한다.
      // 두 번 처리하면 다음 단어 두 개가 겹쳐서 재생될 수 있다.
      const finish = () => {
        if (done) {
          return;
        }

        done = true;
        clearTimeout(watchdog);

        if (this.currentUtterance === utterance) {
          this.currentUtterance = null;
          this.isPlaying = false;
        }

        resolve();
        void this.drainQueue();
      };

      // 일부 브라우저(크롬, 안드로이드)는 onend를 끝내 보내지 않을 때가 있다.
      // 그러면 isPlaying이 계속 true로 남아 이름 뒤의 so, much가 영영 안 나온다.
      // 이름 조각은 짧아서 이 시간 안에 끝나므로, 넘기면 멈춘 것으로 보고 넘어간다.
      const maxMs = 4000 + entry.text.length * 150;
      watchdog = setTimeout(() => {
        if (done) {
          return;
        }

        console.warn(`${name} TTS 응답 없음, 다음 단어로 넘어감`);

        // 이미 다른 소리로 넘어갔다면 그 소리를 끊지 않는다.
        if (this.currentUtterance === utterance) {
          try {
            window.speechSynthesis.cancel();
          } catch {
            // 무시
          }
        }

        finish();
      }, maxMs);

      utterance.onend = finish;
      utterance.onerror = finish;

      try {
        window.speechSynthesis.speak(utterance);
      } catch (error) {
        console.error(`${name} TTS 재생 실패:`, error);
        finish();
      }
    });
  }
}

const audioManager = new AudioManager(SOUND_FILES);

/* --------------------------------------------------------------- */
/* LOVE 콤보                                                       */
/* --------------------------------------------------------------- */

function createSequenceCombo({ sequence, maxTotalMs, onComplete }) {
  let nextIndex = 0;
  let startedAt = null;

  function reset() {
    nextIndex = 0;
    startedAt = null;
  }

  function start(timestamp) {
    nextIndex = 1;
    startedAt = timestamp;
  }

  function add(value, timestamp = performance.now()) {
    const firstValue = sequence[0];

    if (nextIndex === 0) {
      if (value === firstValue) {
        start(timestamp);
      }
      return false;
    }

    if (startedAt === null || timestamp - startedAt > maxTotalMs) {
      reset();
      if (value === firstValue) {
        start(timestamp);
      }
      return false;
    }

    if (value !== sequence[nextIndex]) {
      reset();
      if (value === firstValue) {
        start(timestamp);
      }
      return false;
    }

    nextIndex += 1;

    if (nextIndex === sequence.length) {
      onComplete();
      reset();
      return true;
    }

    return false;
  }

  return { add, reset };
}

const loveCombo = createSequenceCombo({
  sequence: CONFIG.loveCombo.sequence,
  maxTotalMs: CONFIG.loveCombo.maxTotalMs,
  onComplete: () => {
    audioManager.playPriority(CONFIG.loveCombo.soundName);
  },
});

function handleWordTriggered(word) {
  if (!appState.inputEnabled) {
    return;
  }

  appState.experiencedWords.add(word);

  const loveCompleted = loveCombo.add(word);

  if (!loveCompleted) {
    audioManager.enqueue(word);
  }
}

/* --------------------------------------------------------------- */
/* 손가락 상태                                                     */
/* --------------------------------------------------------------- */

function calculateAngle(pointA, pointB, pointC) {
  const vectorBA = {
    x: pointA.x - pointB.x,
    y: pointA.y - pointB.y,
    z: pointA.z - pointB.z,
  };

  const vectorBC = {
    x: pointC.x - pointB.x,
    y: pointC.y - pointB.y,
    z: pointC.z - pointB.z,
  };

  const dotProduct =
    vectorBA.x * vectorBC.x + vectorBA.y * vectorBC.y + vectorBA.z * vectorBC.z;

  const magnitudeBA = Math.hypot(vectorBA.x, vectorBA.y, vectorBA.z);
  const magnitudeBC = Math.hypot(vectorBC.x, vectorBC.y, vectorBC.z);

  if (magnitudeBA === 0 || magnitudeBC === 0) {
    return 180;
  }

  const cosine = Math.min(
    1,
    Math.max(-1, dotProduct / (magnitudeBA * magnitudeBC)),
  );

  return Math.acos(cosine) * (180 / Math.PI);
}

function isFingerFolded(landmarks, fingerIndex) {
  const [startIndex, middleIndex, tipIndex] = FINGER_ANGLE_POINTS[fingerIndex];

  const angle = calculateAngle(
    landmarks[startIndex],
    landmarks[middleIndex],
    landmarks[tipIndex],
  );

  const threshold =
    fingerIndex === 0
      ? CONFIG.foldAngleThreshold + CONFIG.thumbThresholdOffset
      : CONFIG.foldAngleThreshold;

  return angle < threshold;
}

function getRawFoldedStates(landmarks) {
  return FINGER_ANGLE_POINTS.map((_, fingerIndex) =>
    isFingerFolded(landmarks, fingerIndex),
  );
}

function resetFingerTracking() {
  appState.stableFoldedStates = createFingerMatrix(false);
  appState.foldFrameCounts = createCounterMatrix();
  appState.openFrameCounts = createCounterMatrix();
}

function updateFingerStates(rawStates, handSide, triggerWords) {
  const confirmedStates = [];

  for (let fingerIndex = 0; fingerIndex < 5; fingerIndex += 1) {
    const rawFolded = rawStates[fingerIndex];

    if (rawFolded) {
      appState.foldFrameCounts[handSide][fingerIndex] += 1;
      appState.openFrameCounts[handSide][fingerIndex] = 0;
    } else {
      appState.openFrameCounts[handSide][fingerIndex] += 1;
      appState.foldFrameCounts[handSide][fingerIndex] = 0;
    }

    const previousState = appState.stableFoldedStates[handSide][fingerIndex];
    let nextState = previousState;

    if (
      !previousState &&
      appState.foldFrameCounts[handSide][fingerIndex] >=
        CONFIG.foldConfirmFrames
    ) {
      nextState = true;
      handleWordTriggered(triggerWords[fingerIndex]);
    }

    if (
      previousState &&
      appState.openFrameCounts[handSide][fingerIndex] >=
        CONFIG.openConfirmFrames
    ) {
      nextState = false;
    }

    appState.stableFoldedStates[handSide][fingerIndex] = nextState;
    confirmedStates.push(nextState);
  }

  return confirmedStates;
}

/* --------------------------------------------------------------- */
/* MediaPipe / 카메라                                              */
/* --------------------------------------------------------------- */

async function initializeHandLandmarker() {
  try {
    elements.status.textContent = "loading mediapipe...";

    const vision = await FilesetResolver.forVisionTasks(
      CONFIG.mediaPipe.wasmPath,
    );

    elements.status.textContent = "loading hand tracking model...";

    appState.handLandmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: CONFIG.mediaPipe.modelPath,
        delegate: "CPU",
      },
      runningMode: "VIDEO",
      numHands: 2,
      minHandDetectionConfidence: 0.45,
      minHandPresenceConfidence: 0.45,
      minTrackingConfidence: 0.45,
    });

    elements.status.textContent = "ready! enter a name to start.";
    updateStartButtonState();
  } catch (error) {
    console.error(error);
    elements.status.textContent = "couldn't load the hand tracking model.";
  }
}

function updateStartButtonState() {
  const nameFilled = elements.recipientNameInput.value.trim().length > 0;
  elements.startButton.disabled = !appState.handLandmarker || !nameFilled;
}

async function startWebcam() {
  if (!appState.handLandmarker) {
    elements.status.textContent = "hand tracking model isn't ready yet.";
    return;
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    elements.status.textContent = "this browser doesn't support camera access.";
    return;
  }

  try {
    elements.startButton.disabled = true;
    elements.status.textContent = "getting camera and audio ready...";

    const audioReady = await audioManager.unlock();

    if (!audioReady) {
      elements.status.textContent = "couldn't set up audio.";
      elements.startButton.disabled = false;
      return;
    }

    let stream;

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
    } catch (error) {
      // 데스크탑 웹캠은 facingMode를 지원하지 않는 경우가 있어 조건 없이 한 번 더 시도한다.
      if (
        error.name === "NotFoundError" ||
        error.name === "OverconstrainedError"
      ) {
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        });
      } else {
        throw error;
      }
    }

    elements.video.srcObject = stream;
    await elements.video.play();

    appState.webcamRunning = true;
    appState.inputEnabled = false;
    appState.readyStartedAt = null;
    appState.allFoldedStartedAt = null;

    resetFingerTracking();
    loveCombo.reset();
    audioManager.clear({ stopCurrent: true });

    elements.setupScreen.classList.add("is-hidden");
    elements.stage.classList.add("is-visible");
    elements.guide.classList.add("is-visible");

    elements.status.textContent = "open both hands, all ten fingers.";

    predictWebcam();
  } catch (error) {
    console.error(error);
    elements.startButton.disabled = false;

    if (error.name === "NotAllowedError") {
      elements.status.textContent = "camera access was denied.";
    } else if (error.name === "NotFoundError") {
      elements.status.textContent = "no camera found on this device.";
    } else if (error.name === "NotReadableError") {
      elements.status.textContent =
        "camera is in use by another app. close it and try again.";
    } else {
      elements.status.textContent = "couldn't start the camera.";
    }
  }
}

function predictWebcam() {
  if (
    !appState.webcamRunning ||
    !appState.handLandmarker ||
    appState.endingStarted
  ) {
    return;
  }

  if (
    elements.canvas.width !== elements.video.videoWidth ||
    elements.canvas.height !== elements.video.videoHeight
  ) {
    elements.canvas.width = elements.video.videoWidth;
    elements.canvas.height = elements.video.videoHeight;
  }

  if (elements.video.currentTime !== appState.lastVideoTime) {
    appState.lastVideoTime = elements.video.currentTime;

    const results = appState.handLandmarker.detectForVideo(
      elements.video,
      performance.now(),
    );

    drawScene(results);
  }

  appState.animationFrameId = window.requestAnimationFrame(predictWebcam);
}

/* --------------------------------------------------------------- */
/* 화면 표시                                                       */
/* --------------------------------------------------------------- */

function drawFingerWords(landmarks, triggerWords, displayWords) {
  for (
    let fingerIndex = 0;
    fingerIndex < FINGERTIP_INDEXES.length;
    fingerIndex += 1
  ) {
    const fingertip = landmarks[FINGERTIP_INDEXES[fingerIndex]];
    const label = displayWords[fingerIndex];
    const triggerKey = triggerWords[fingerIndex];

    const x = fingertip.x * elements.canvas.width;
    const y = fingertip.y * elements.canvas.height;

    let fontSize = Math.max(18, elements.canvas.width * 0.028);

    if (label.length >= 4) {
      fontSize *= 0.72;
    } else if (label.length >= 3) {
      fontSize *= 0.84;
    }

    context.save();
    context.translate(x, y);
    context.scale(-1, 1);

    context.font = `200 ${fontSize}px "Helvetica Neue", Arial, sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "bottom";

    context.fillStyle = appState.experiencedWords.has(triggerKey)
      ? "rgba(255, 20, 147, 0.6)"
      : "#ff1493";

    context.fillText(label, 0, -28);
    context.restore();
  }
}

function updateReadyState(leftRawStates, rightRawStates) {
  const allTenOpen = [...leftRawStates, ...rightRawStates].every(
    (folded) => !folded,
  );

  if (!allTenOpen) {
    appState.readyStartedAt = null;
    elements.status.textContent = "open both hands, all ten fingers.";
    return false;
  }

  if (appState.readyStartedAt === null) {
    appState.readyStartedAt = performance.now();
  }

  const heldMs = performance.now() - appState.readyStartedAt;
  elements.status.textContent = "hold still for a moment.";

  if (heldMs < CONFIG.readyHoldMs) {
    return false;
  }

  resetFingerTracking();

  appState.inputEnabled = true;
  appState.readyStartedAt = null;

  elements.status.textContent = "ready! fold your fingers one by one.";

  return true;
}

function drawScene(results) {
  context.clearRect(0, 0, elements.canvas.width, elements.canvas.height);

  if (!results.landmarks?.length) {
    elements.status.textContent = appState.inputEnabled
      ? "show both hands to the camera."
      : "open both hands, all ten fingers.";

    appState.readyStartedAt = null;
    appState.allFoldedStartedAt = null;
    return;
  }

  const sortedHands = [...results.landmarks].sort(
    (handA, handB) => handA[0].x - handB[0].x,
  );

  const drawingUtils = new DrawingUtils(context);
  const handData = [];

  for (let handIndex = 0; handIndex < sortedHands.length; handIndex += 1) {
    const landmarks = sortedHands[handIndex];
    const handSide = handIndex === 0 ? "left" : "right";

    const triggerWords = WORDS[handSide];
    const displayWords = DISPLAY_WORDS[handSide];

    const rawStates = getRawFoldedStates(landmarks);

    drawingUtils.drawConnectors(landmarks, HandLandmarker.HAND_CONNECTIONS, {
      color: "rgba(255,255,255,0.28)",
      lineWidth: 2,
    });

    drawingUtils.drawLandmarks(landmarks, {
      color: "rgba(255,154,210,0.55)",
      fillColor: "rgba(255,255,255,0.75)",
      lineWidth: 1,
      radius: 3,
    });

    drawFingerWords(landmarks, triggerWords, displayWords);

    handData.push({ handSide, rawStates });
  }

  if (handData.length !== 2) {
    appState.readyStartedAt = null;
    appState.allFoldedStartedAt = null;

    elements.status.textContent = appState.inputEnabled
      ? "show both hands to the camera."
      : "open both hands, all ten fingers.";

    return;
  }

  const leftData = handData.find((item) => item.handSide === "left");
  const rightData = handData.find((item) => item.handSide === "right");

  if (!leftData || !rightData) {
    return;
  }

  if (!appState.inputEnabled) {
    updateReadyState(leftData.rawStates, rightData.rawStates);
    return;
  }

  const leftStableStates = updateFingerStates(
    leftData.rawStates,
    "left",
    WORDS.left,
  );

  const rightStableStates = updateFingerStates(
    rightData.rawStates,
    "right",
    WORDS.right,
  );

  elements.status.textContent = `${appState.experiencedWords.size}/10`;

  checkEnding(leftStableStates, rightStableStates);
}

/* --------------------------------------------------------------- */
/* 사용법 팝업                                                     */
/* --------------------------------------------------------------- */

function openHelp() {
  elements.helpModal.classList.add("is-visible");
  elements.helpModal.setAttribute("aria-hidden", "false");
  elements.helpButton.setAttribute("aria-expanded", "true");
  elements.helpCloseButton.focus();
}

function closeHelp({ restoreFocus = true } = {}) {
  elements.helpModal.classList.remove("is-visible");
  elements.helpModal.setAttribute("aria-hidden", "true");
  elements.helpButton.setAttribute("aria-expanded", "false");

  if (restoreFocus) {
    elements.helpButton.focus();
  }
}

function initializeHelpModal() {
  elements.helpButton.addEventListener("click", openHelp);
  elements.helpBackdrop.addEventListener("click", () => closeHelp());
  elements.helpCloseButton.addEventListener("click", () => closeHelp());
  elements.helpConfirmButton.addEventListener("click", () => closeHelp());

  document.addEventListener("keydown", (event) => {
    if (
      event.key === "Escape" &&
      elements.helpModal.classList.contains("is-visible")
    ) {
      closeHelp();
    }
  });
}

/* --------------------------------------------------------------- */
/* 엔딩                                                            */
/* --------------------------------------------------------------- */

function hasExperiencedAllWords() {
  return [...WORDS.left, ...WORDS.right].every((word) =>
    appState.experiencedWords.has(word),
  );
}

function checkEnding(leftFoldedStates, rightFoldedStates) {
  if (!hasExperiencedAllWords()) {
    appState.allFoldedStartedAt = null;
    return;
  }

  const leftFoldedCount = leftFoldedStates.filter(Boolean).length;
  const rightFoldedCount = rightFoldedStates.filter(Boolean).length;

  // 엄지 인식이 흔들려도 주먹으로 인정한다.
  const bothHandsClosed = leftFoldedCount >= 4 && rightFoldedCount >= 4;

  if (!bothHandsClosed) {
    appState.allFoldedStartedAt = null;
    return;
  }

  if (appState.allFoldedStartedAt === null) {
    appState.allFoldedStartedAt = performance.now();
    elements.status.textContent = "hold still for a moment.";
    return;
  }

  const heldMs = performance.now() - appState.allFoldedStartedAt;

  if (heldMs >= CONFIG.endingHoldMs) {
    startEnding();
  }
}

function startEnding() {
  if (appState.endingStarted) {
    return;
  }

  appState.endingStarted = true;
  appState.webcamRunning = false;

  if (appState.animationFrameId !== null) {
    cancelAnimationFrame(appState.animationFrameId);
  }

  audioManager.clear({ stopCurrent: true });
  loveCombo.reset();

  elements.status.textContent = "";
  elements.endingMessage.textContent = buildEndingMessage();

  elements.stage.classList.add("is-hidden");
  elements.stage.classList.remove("is-visible");
  elements.guide.classList.add("is-hidden");
  elements.guide.classList.remove("is-visible");

  elements.helpButton.style.display = "none";
  closeHelp({ restoreFocus: false });

  window.setTimeout(() => {
    elements.ending.classList.add("is-visible");
    elements.ending.setAttribute("aria-hidden", "false");
  }, 900);

  const stream = elements.video.srcObject;

  if (stream instanceof MediaStream) {
    window.setTimeout(() => {
      for (const track of stream.getTracks()) {
        track.stop();
      }
    }, 2200);
  }
}

/* --------------------------------------------------------------- */
/* 배경 이미지 선택                                                */
/* --------------------------------------------------------------- */

function initializeBackgroundPicker() {
  elements.backgroundInput.addEventListener("change", () => {
    const file = elements.backgroundInput.files?.[0];

    if (!file) {
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    document.body.style.setProperty("--background-image", `url("${objectUrl}")`);

    elements.backgroundThumb.style.backgroundImage = `url("${objectUrl}")`;
    elements.backgroundThumb.classList.add("has-image");
    elements.backgroundFileName.textContent = file.name;
  });
}

/* --------------------------------------------------------------- */
/* 시작 (이름 입력 폼)                                             */
/* --------------------------------------------------------------- */

function initializeSetupForm() {
  elements.recipientNameInput.addEventListener("input", updateStartButtonState);

  elements.setupForm.addEventListener("submit", (event) => {
    event.preventDefault();

    const recipientName = elements.recipientNameInput.value.trim();

    if (!recipientName) {
      elements.recipientNameInput.focus();
      return;
    }

    appState.senderName = elements.senderNameInput.value.trim();
    applyRecipientName(recipientName);

    if (elements.helpEndingLine) {
      elements.helpEndingLine.textContent = `love confession to ${recipientName}.`;
    }

    void startWebcam();
  });
}

/* --------------------------------------------------------------- */
/* 초기화                                                          */
/* --------------------------------------------------------------- */

initializeHelpModal();
initializeBackgroundPicker();
initializeSetupForm();
initializeHandLandmarker();
