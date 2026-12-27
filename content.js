// Quora 阅读助手 - content script
// 每个回答或 VOA 文章正文上方显示一个按钮，点击后一次性翻译全文，并生成中文讲解
(() => {
  'use strict';

  const API_URL = 'https://api.deepseek.com/chat/completions';
  const DEFAULTS = {
    apiKey: '',
    model: 'deepseek-chat',
    ttsVoice: '',
  };

  // 回答正文容器（两种类名在同一个元素上，逗号写法只为了类名变动时兜底）
  const ANSWER_SELECTOR = '.spacing_log_answer_content, .puppeteer_test_answer_content';
  // VOA 文章正文容器：标题在外面，正文段落都在 .wsw 里
  const VOA_ARTICLE_SELECTOR = '#article-content .wsw';
  const ZH_CLASS = 'ep-zh';
  const HL_CLASS = 'ep-unknown-word';
  const WORD_CLASS = 'ep-word';
  const BAR_ID = 'ep-bar';
  const PANEL_ID = 'ep-panel';
  const WORD_POPUP_ID = 'ep-word-popup';
  const WORD_HINT_ID = 'ep-word-hint';
  const SPEAK_BTN_CLASS = 'ep-speak';
  const COMMENT_HOST_CLASS = 'ep-comment';
  const COMMENT_BOX_SEL = '.q-box.qu-ml--small.qu-flex--auto';
  const FONT = '-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

  const LABEL_SHOW = '中文翻译 + 讲解';
  const CHUNK_SIZE = 20; // 一次请求最多翻译的段落数
  const WORD_CHUNK_SIZE = 80; // 一次请求最多还原的单词数
  const MAX_TOKENS = 8192; // DeepSeek 默认只给 4096，长回答的中文会被截断
  const EXPLAIN_MAX_CHARS = 12000;
  const WORD_CONTEXT_MAX_CHARS = 1200;
  const WORD_LIST_FILE = 'merged_wordlist.txt';
  const LEARNED_KEY = 'ep-learned-lemmas';
  const LEARNED_VERSION = 2; // 提示词或词表口径变了就递增，让旧缓存自动作废
  const MARKED_KEY = 'ep-marked-words';
  const MARKED_VERSION = 2; // 1 是旧版词形数组，2 是带词族的版本
  const MARKED_CLASS = 'ep-marked-word';
  // 算作一个段落的元素
  const BLOCK_SEL = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre';
  // 任意网站取单词上下文用的块级元素（div 等没有语义的元素也算）
  const CONTEXT_BLOCK_SEL = `${BLOCK_SEL}, div, td, th, dt, dd, figcaption, section, article`;
  // 不属于可点单词范围的元素和 ARIA 角色（链接、按钮、输入框、可编辑区域）
  const INTERACTIVE_TAGS = new Set([
    'A',
    'BUTTON',
    'INPUT',
    'TEXTAREA',
    'SELECT',
    'OPTION',
    'OPTGROUP',
    'LABEL',
    'SUMMARY',
  ]);
  const INTERACTIVE_ROLES = new Set([
    'link',
    'button',
    'textbox',
    'searchbox',
    'combobox',
    'menuitem',
    'tab',
    'checkbox',
    'radio',
    'switch',
  ]);
  // <button>/<a> 以外的按钮：靠 pointer 光标、onclick 或类名（如 Quora 的「(more)」）识别
  const CONTROL_TOKENS = new Set([
    'btn',
    'button',
    'clickable',
    'click',
    'expand',
    'collapse',
    'toggle',
    'readmore',
    'showmore',
    'loadmore',
  ]);
  const POINTER_TOKENS = new Set(['pointer', 'cursor', 'more', 'link', 'action']);
  // 元素里有这些块级内容就说明是正文容器，不是按钮
  const CONTROL_BLOCK_SEL =
    'p, div, ul, ol, li, h1, h2, h3, h4, h5, h6, blockquote, pre, table, section, article, header, footer, form, nav, main, aside';
  const CONTROL_MAX_TEXT = 80; // 按钮文字通常很短，超过这个长度按正文处理
  const GLOBAL_WORD_BATCH = 5000; // 任意网站一次最多包 5000 个单词，剩下的下一批继续
  const wordBlocks = new WeakMap(); // 单词 span -> 它所在的段落元素

  const SYSTEM_TRANSLATE =
    '你是专业的英译中翻译。用户发来一篇按段落编号的英文文章，请把每一段翻译成简洁、自然的中文。' +
    '只返回 JSON 对象，格式：{"translation": ["第1段的中文", "第2段的中文", ...]}。' +
    'translation 的长度必须等于段落数量，顺序与编号一一对应。不要输出 JSON 以外的任何内容。';

  const SYSTEM_WORD_LEMMAS =
    '你是英语词形还原助手。用户会发来一个 JSON 数组，里面是一组英文单词的词形（可能包含缩写、所有格和连字符词），' +
    '请按数组顺序逐个给出它们可能的词典原形（lemma），并补充去掉派生后缀后对应的基础词头，不要翻译、不要解释。' +
    '规则：名词还原为单数（children→child、mice→mouse）；动词还原为不定式（was→be、went→go、running→run、studies→study）；' +
    '形容词和副词还原为原级（bigger→big、best→good）；代词、冠词、介词、连词、数词保持原形；' +
    '人名、地名、机构名、星期、月份等专有名词保持原样；缩写展开为原形（don\'t→do not、it\'s→it be 或 it have、I\'m→I be），所有格还原为名词原形（China\'s→China）。' +
    '词表只收基础词头，所以带派生后缀的单词还要把常见的基础词也列为候选，例如 dangerously→["dangerously", "dangerous"]、' +
    'quickly→["quickly", "quick"]、happiness→["happiness", "happy"]、decision→["decision", "decide"]、teacher→["teacher", "teach"]。' +
    '只能列真实存在且相关的英语词，不要生造。' +
    '如果一个词形可能对应多个原形，就在它对应的数组里列出多个候选；缩写的各个词也拆开列出（don\'t→["do","not"]）。' +
    '普通单词用小写，专有名词保持首字母大写。' +
    '只返回 JSON 对象，格式：{"lemmas": [["原形1"], ["原形1", "原形2"], ...]}。' +
    'lemmas 的长度必须等于输入数组长度，顺序与输入数组一一对应，每个位置必须是至少包含一个原形的数组。不要输出 JSON 以外的任何内容。';

  const SYSTEM_EXPLAIN =
    '你是英语学习助手，用户英语水平很低。根据用户发来的问题和英文回答，用最简单的中文输出讲解。' +
    '只返回 JSON 对象，格式：{"summary": "两句话概括这个回答讲了什么", ' +
    '"explanation": "用大白话解释回答者的观点和思路：他为什么这么说、依据是什么。直接讲中文，不要引用英文原文", ' +
    '"phrases": [{"phrase": "英文常见短语", "phonetic": "美式音标", "meaning": "中文意思"}], ' +
    '"sentences": [{"english": "原文中最难的句子", "chinese": "中文翻译", "why": "难在哪里：语法、习语还是文化背景，一两句话"}]}。' +
    'phrases 从原文中挑 5 到 8 个最值得学的常见短语（固定搭配、习语、动词短语），' +
    '不要列单个单词；原文里没有常见短语时返回空数组。' +
    'sentences 列 2 到 4 个难句。不要输出 JSON 以外的任何内容。';

  const SYSTEM_CHAT =
    '你是英语学习助手，正在帮助一个英语水平很低的用户读懂一篇 Quora 英文回答。' +
    '下面给出这篇回答相关的问题、英文原文和已经生成的中文讲解。' +
    '请结合这些内容，用简单、自然的中文回答用户的追问；涉及英文原句时可以引用并解释。' +
    '不要编造原文里没有的信息。';

  const SYSTEM_EXPLAIN_ARTICLE =
    '你是英语学习助手，用户英语水平很低。根据用户发来的文章标题和英文文章，用最简单的中文输出讲解。' +
    '只返回 JSON 对象，格式：{"summary": "两句话概括这篇文章讲了什么", ' +
    '"explanation": "用大白话解释文章的主要内容和观点，直接讲中文，不要引用英文原文", ' +
    '"phrases": [{"phrase": "英文常见短语", "phonetic": "美式音标", "meaning": "中文意思"}], ' +
    '"sentences": [{"english": "原文中最难的句子", "chinese": "中文翻译", "why": "难在哪里：语法、习语还是文化背景，一两句话"}]}。' +
    'phrases 从原文中挑 5 到 8 个最值得学的常见短语（固定搭配、习语、动词短语），' +
    '不要列单个单词；原文里没有常见短语时返回空数组。' +
    'sentences 列 2 到 4 个难句。不要输出 JSON 以外的任何内容。';

  const SYSTEM_CHAT_ARTICLE =
    '你是英语学习助手，正在帮助一个英语水平很低的用户读懂一篇英文文章。' +
    '下面给出这篇文章的标题、英文原文和已经生成的中文讲解。' +
    '请结合这些内容，用简单、自然的中文回答用户的追问；涉及英文原句时可以引用并解释。' +
    '不要编造原文里没有的信息。';

  const SYSTEM_WORD =
    '你是英语词典和语篇分析助手，用户英语水平很低。用户会发来一个英文单词、它所在的英文句子，以及可选的所在段落。' +
    '请结合这个句子，用最简单、自然的中文讲解这个单词。只返回 JSON 对象，格式：' +
    '{"senses": [{"pos": "词性，如 n. / v. / adj.", "meaning": "中文释义"}], ' +
    '"lemma": "这个单词的词典原形，小写", ' +
    '"forms": ["同族词形1", "同族词形2"], ' +
    '"inSentence": "这个单词在本句中具体是什么意思", ' +
    '"role": "它在本句中的作用和价值，比如承担什么句子成分、对句意的贡献，一两句话", ' +
    '"change": "含义变化：本句用的是本义、引申义、比喻义还是固定搭配义，和常见含义有什么联系或变化，一两句话"}。' +
    'senses 要尽可能全面地列出这个单词所有可能的词性和含义（包括常见搭配义），不要只列本句用到的义项。' +
    'forms 要尽可能多列这个单词常见、真实存在的同族词形，包括原形、屈折变化和不同词性的派生词' +
    '（例如 decide 的同族词有 decision、decisive、decisively、decides、decided、deciding），但不要生造单词。' +
    'inSentence、role、change 必须针对用户给出的这个句子，不要泛泛而谈。' +
    '只返回 JSON 对象，不要输出 JSON 以外的任何内容。';

  // ---------- 设置 ----------
  let settings = { ...DEFAULTS };
  const cache = new Map(); // 请求内容 -> Promise

  function loadSettings() {
    chrome.storage.sync.get(DEFAULTS, (saved) => {
      if (saved.apiKey !== settings.apiKey) cache.clear();
      settings = saved;
    });
  }
  loadSettings();
  chrome.storage.sync.onChanged.addListener((_changes, area) => {
    if (area === 'sync') loadSettings();
  });

  // ---------- 请求 DeepSeek ----------
  async function fetchJson(system, user) {
    if (!settings.apiKey) throw new Error('NO_KEY');

    const response = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model || DEFAULTS.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.3,
        stream: false,
        max_tokens: MAX_TOKENS,
        response_format: { type: 'json_object' },
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const body = await response.json();
    if (body?.choices?.[0]?.finish_reason === 'length') throw new Error('输出被截断，请重试');
    const text = body?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('没有返回内容');

    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('返回格式错误');
    const data = JSON.parse(text.slice(start, end + 1));
    if (!data || typeof data !== 'object') throw new Error('返回格式错误');
    return data;
  }

  // 追问用：返回一段普通文字，不需要 JSON 格式
  async function fetchChat(messages) {
    if (!settings.apiKey) throw new Error('NO_KEY');

    const response = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model || DEFAULTS.model,
        messages,
        temperature: 0.4,
        stream: false,
        max_tokens: 2048,
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const body = await response.json();
    if (body?.choices?.[0]?.finish_reason === 'length') throw new Error('回答被截断，请重试');
    const text = body?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('没有返回内容');
    return text;
  }

  function chatJson(system, user, fresh = false) {
    const key = `${system}\n${user}`;
    // fresh：跳过缓存重新请求（上次结果段数对不上时用）
    if (fresh || !cache.has(key)) {
      const pending = fetchJson(system, user).catch((error) => {
        cache.delete(key);
        throw error;
      });
      cache.set(key, pending);
    }
    return cache.get(key);
  }

  const asText = (value) => (typeof value === 'string' ? value.trim() : '');
  const asList = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []);

  // ---------- 单词原形：学习表 + 词表查询 ----------
  // 前后必须是字母、数字、下划线以外的字符；中间保留撇号和连字符
  const WORD_RE = /(?<![A-Za-z0-9_])[A-Za-z]+(?:['\u2019-][A-Za-z]+)*(?![A-Za-z0-9_])/g;

  const normForm = (text) => text.trim().toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ');
  const normLemma = (text) => normForm(text).replace(/\.+$/, '');

  // 标记过的单词：按「词族」保存（原形 + 屈折变化 + 不同词性的派生词）。
  // 页面上出现同族任意一个词形都显示为绿色；数据存在 chrome.storage.local，跨页面、跨标签页有效。
  const MARKED_MAX_FORMS = 60;
  const markedWords = new Set(); // 所有已标记词族的词形（渲染时直接查这个集合）
  const markedLemmas = new Set(); // 所有已标记词族的原形
  const markedFamilies = new Map(); // 词族 key -> { lemmas: Set, forms: Set, updatedAt }
  let markedReady = null;
  let markedWrite = Promise.resolve();

  function markedKeyOf(text) {
    if (typeof text !== 'string') return '';
    const key = normForm(text);
    return /^[a-z]+(?:['-][a-z]+)*$/.test(key) ? key : '';
  }

  function parseWordForms(value) {
    const items = Array.isArray(value) ? value : [];
    const out = [];
    for (const item of items) {
      const key = markedKeyOf(item);
      if (key && !out.includes(key)) out.push(key);
      if (out.length >= MARKED_MAX_FORMS) break;
    }
    return out;
  }

  // 常见不规则词形：模型没返回、或用户点标记时模型还没返回，也能按原形补全
  const IRREGULAR_FORMS = {
    be: ['am', 'is', 'are', 'was', 'were', 'been', 'being'],
    have: ['has', 'had', 'having'],
    do: ['does', 'did', 'done', 'doing'],
    go: ['goes', 'went', 'gone', 'going'],
    run: ['runs', 'ran', 'running'],
    come: ['comes', 'came', 'coming'],
    see: ['sees', 'saw', 'seen', 'seeing'],
    take: ['takes', 'took', 'taken', 'taking'],
    make: ['makes', 'made', 'making'],
    get: ['gets', 'got', 'gotten', 'getting'],
    give: ['gives', 'gave', 'given', 'giving'],
    know: ['knows', 'knew', 'known', 'knowing'],
    think: ['thinks', 'thought', 'thinking'],
    say: ['says', 'said', 'saying'],
    tell: ['tells', 'told', 'telling'],
    find: ['finds', 'found', 'finding'],
    leave: ['leaves', 'left', 'leaving'],
    feel: ['feels', 'felt', 'feeling'],
    bring: ['brings', 'brought', 'bringing'],
    begin: ['begins', 'began', 'begun', 'beginning'],
    keep: ['keeps', 'kept', 'keeping'],
    hold: ['holds', 'held', 'holding'],
    write: ['writes', 'wrote', 'written', 'writing'],
    stand: ['stands', 'stood', 'standing'],
    hear: ['hears', 'heard', 'hearing'],
    mean: ['means', 'meant', 'meaning'],
    meet: ['meets', 'met', 'meeting'],
    pay: ['pays', 'paid', 'paying'],
    sit: ['sits', 'sat', 'sitting'],
    speak: ['speaks', 'spoke', 'spoken', 'speaking'],
    lead: ['leads', 'led', 'leading'],
    grow: ['grows', 'grew', 'grown', 'growing'],
    lose: ['loses', 'lost', 'losing'],
    fall: ['falls', 'fell', 'fallen', 'falling'],
    send: ['sends', 'sent', 'sending'],
    build: ['builds', 'built', 'building'],
    understand: ['understands', 'understood', 'understanding'],
    draw: ['draws', 'drew', 'drawn', 'drawing'],
    break: ['breaks', 'broke', 'broken', 'breaking'],
    spend: ['spends', 'spent', 'spending'],
    cut: ['cuts', 'cutting'],
    rise: ['rises', 'rose', 'risen', 'rising'],
    drive: ['drives', 'drove', 'driven', 'driving'],
    buy: ['buys', 'bought', 'buying'],
    wear: ['wears', 'wore', 'worn', 'wearing'],
    choose: ['chooses', 'chose', 'chosen', 'choosing'],
    sleep: ['sleeps', 'slept', 'sleeping'],
    child: ['children'],
    person: ['people'],
    man: ['men'],
    woman: ['women'],
    mouse: ['mice'],
    foot: ['feet'],
    tooth: ['teeth'],
    goose: ['geese'],
    good: ['better', 'best'],
    bad: ['worse', 'worst'],
    far: ['farther', 'farthest', 'further', 'furthest'],
    much: ['more', 'most'],
    many: ['more', 'most'],
  };

  function shouldDoubleFinal(word) {
    if (word.length < 3) return false;
    const vowels = 'aeiou';
    const last = word[word.length - 1];
    const middle = word[word.length - 2];
    const first = word[word.length - 3];
    return !vowels.includes(first) && vowels.includes(middle) && !vowels.includes(last) && !'wxy'.includes(last);
  }

  // 按词性生成规则变化（复数、过去式、-ing、比较级/最高级），不需要 AI。
  // 不知道词性时不生成规则变化，避免给 new 生成 news 这类误匹配。
  function inflectionCandidates(word, posTags) {
    const w = markedKeyOf(word);
    if (!w || !/^[a-z]+$/.test(w) || w.length < 2) return [];
    const tags = posTags instanceof Set ? posTags : new Set();
    const out = new Set();
    const add = (candidate) => {
      if (candidate && candidate !== w) out.add(candidate);
    };
    // 不规则词形是人工整理的，词性未知时也可以安全补上
    for (const variant of IRREGULAR_FORMS[w] || []) add(variant);
    if (!tags.size) return [...out];

    if (tags.has('v') || tags.has('n')) {
      if (
        w.endsWith('s') ||
        w.endsWith('x') ||
        w.endsWith('z') ||
        w.endsWith('ch') ||
        w.endsWith('sh') ||
        w.endsWith('o')
      ) {
        add(`${w}es`);
      } else if (/[^aeiou]y$/.test(w)) {
        add(`${w.slice(0, -1)}ies`);
      } else {
        add(`${w}s`);
      }
    }
    if (tags.has('v')) {
      if (w.endsWith('e')) add(`${w}d`);
      else if (/[^aeiou]y$/.test(w)) add(`${w.slice(0, -1)}ied`);
      else {
        add(`${w}ed`);
        if (shouldDoubleFinal(w)) add(`${w}${w.slice(-1)}ed`);
      }
      if (w.endsWith('ie')) add(`${w.slice(0, -2)}ying`);
      else if (w.endsWith('e') && !w.endsWith('ee')) add(`${w.slice(0, -1)}ing`);
      else {
        add(`${w}ing`);
        if (shouldDoubleFinal(w)) add(`${w}${w.slice(-1)}ing`);
      }
    }
    if (tags.has('adj')) {
      if (w.endsWith('e')) {
        add(`${w}r`);
        add(`${w}st`);
      } else if (/[^aeiou]y$/.test(w)) {
        add(`${w.slice(0, -1)}ier`);
        add(`${w.slice(0, -1)}iest`);
      } else {
        add(`${w}er`);
        add(`${w}est`);
        if (shouldDoubleFinal(w)) {
          add(`${w}${w.slice(-1)}er`);
          add(`${w}${w.slice(-1)}est`);
        }
      }
    }
    return [...out];
  }

  // 把新词族和已有词族合并：词形或原形有重合就视为同一个词族
  function mergeMarkedFamily(groups, rawLemmas, rawForms, updatedAt) {
    const lemmas = new Set();
    const forms = new Set();
    for (const item of rawLemmas || []) {
      const key = markedKeyOf(item);
      if (key) lemmas.add(key);
    }
    for (const item of rawForms || []) {
      const key = markedKeyOf(item);
      if (key) forms.add(key);
    }
    if (!lemmas.size && !forms.size) return { changed: false };

    const tokens = new Set([...lemmas, ...forms]);
    const overlapping = [];
    for (const [familyKey, family] of groups) {
      for (const token of [...family.lemmas, ...family.forms]) {
        if (tokens.has(token)) {
          overlapping.push([familyKey, family]);
          break;
        }
      }
    }

    let stamp = Number(updatedAt) || 0;
    for (const [, family] of overlapping) {
      for (const lemma of family.lemmas) lemmas.add(lemma);
      for (const form of family.forms) forms.add(form);
      stamp = Math.max(stamp, family.updatedAt || 0);
    }

    if (overlapping.length === 1) {
      const existing = overlapping[0][1];
      const same =
        existing.lemmas.size === lemmas.size &&
        existing.forms.size === forms.size &&
        [...existing.lemmas].every((item) => lemmas.has(item)) &&
        [...existing.forms].every((item) => forms.has(item));
      if (same) return { changed: false, key: overlapping[0][0] };
    }

    for (const [familyKey] of overlapping) groups.delete(familyKey);
    const listLemmas = [...lemmas].sort();
    const listForms = [...forms].sort();
    const key = listLemmas[0] || listForms[0];
    groups.set(key, { lemmas, forms, updatedAt: stamp });
    return { changed: true, key };
  }

  function parseMarkedFamilies(stored) {
    const groups = new Map();
    if (Array.isArray(stored)) {
      // 旧版本只存了被标记的词形
      for (const item of stored) {
        const key = markedKeyOf(item);
        if (key) mergeMarkedFamily(groups, [], [key], 0);
      }
    } else if (stored && stored.version === MARKED_VERSION && Array.isArray(stored.groups)) {
      for (const entry of stored.groups) {
        if (!entry || typeof entry !== 'object') continue;
        mergeMarkedFamily(
          groups,
          Array.isArray(entry.lemmas) ? entry.lemmas : [],
          Array.isArray(entry.forms) ? entry.forms : [],
          entry.updatedAt,
        );
      }
    }
    return groups;
  }

  function rebuildMarkedIndex() {
    markedWords.clear();
    markedLemmas.clear();
    for (const family of markedFamilies.values()) {
      for (const form of family.forms) markedWords.add(form);
      for (const lemma of family.lemmas) markedLemmas.add(lemma);
    }
  }

  function setMarkedFamilies(stored) {
    const groups = parseMarkedFamilies(stored);
    markedFamilies.clear();
    for (const [key, family] of groups) markedFamilies.set(key, family);
    rebuildMarkedIndex();
  }

  function loadMarkedWords() {
    if (!markedReady) {
      markedReady = new Promise((resolve) => {
        chrome.storage.local.get(MARKED_KEY, (data) => {
          setMarkedFamilies(data?.[MARKED_KEY]);
          resolve();
        });
      });
    }
    return markedReady;
  }

  function isWordMarked(word) {
    const key = normForm(word);
    if (!key) return false;
    if (markedWords.has(key)) return true;
    // 翻译时学到的「词形 → 原形」关系也直接用来命中，不需要再请求 AI
    const cached = learned && learned.get(key);
    if (!cached) return false;
    for (const lemma of cached) {
      const lemmaKey = markedKeyOf(lemma);
      if (lemmaKey && markedLemmas.has(lemmaKey)) return true;
    }
    return false;
  }

  function applyMarkedWords() {
    for (const span of document.querySelectorAll(`span.${WORD_CLASS}`)) {
      span.classList.toggle(MARKED_CLASS, isWordMarked(span.textContent || ''));
    }
  }

  function serializeMarkedFamilies() {
    return {
      version: MARKED_VERSION,
      groups: [...markedFamilies.values()].map((family) => ({
        lemmas: [...family.lemmas].sort(),
        forms: [...family.forms].sort(),
        updatedAt: family.updatedAt || 0,
      })),
    };
  }

  function saveMarkedWords() {
    const payload = serializeMarkedFamilies();
    markedWrite = markedWrite
      .then(() => new Promise((resolve) => {
        chrome.storage.local.set({ [MARKED_KEY]: payload }, () => resolve());
      }))
      .catch(() => {});
    return markedWrite;
  }

  // 收集一个词族的原形和词形：AI 返回的 + 本地规则生成的 + 翻译时已经学到的
  function collectMarkedFamily(wordKey, info) {
    const lemmas = new Set();
    const forms = new Set([wordKey]);
    const posTags = info && info.posTags instanceof Set ? info.posTags : null;
    const addLemma = (value) => {
      const key = markedKeyOf(value);
      if (!key) return;
      lemmas.add(key);
      forms.add(key);
    };
    const addForm = (value) => {
      const key = markedKeyOf(value);
      if (!key) return;
      forms.add(key);
      const cached = learned && learned.get(key);
      if (cached) for (const lemma of cached) addLemma(lemma);
    };

    if (info) {
      addLemma(info.lemma);
      if (Array.isArray(info.forms)) for (const form of info.forms) addForm(form);
    }
    const ownCached = learned && learned.get(wordKey);
    if (ownCached) for (const lemma of ownCached) addLemma(lemma);

    if (lemmas.size) {
      for (const lemma of lemmas) {
        for (const variant of inflectionCandidates(lemma, posTags)) forms.add(variant);
      }
      // 已经学过的同族词形也一起收进来
      for (const [form, formLemmas] of learned || []) {
        for (const formLemma of formLemmas) {
          if (lemmas.has(markedKeyOf(formLemma))) {
            forms.add(form);
            break;
          }
        }
      }
    }
    return { lemmas, forms };
  }

  function removeMarkedFamily(wordKey) {
    const lemmas = new Set();
    const cached = learned && learned.get(wordKey);
    if (cached) {
      for (const lemma of cached) {
        const key = markedKeyOf(lemma);
        if (key) lemmas.add(key);
      }
    }
    for (const [familyKey, family] of [...markedFamilies]) {
      let hit = family.forms.has(wordKey);
      if (!hit) {
        for (const lemma of family.lemmas) {
          if (lemmas.has(lemma)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) markedFamilies.delete(familyKey);
    }
  }

  async function setWordMarked(word, marked, info) {
    const key = markedKeyOf(word);
    if (!key) return;
    await loadMarkedWords();
    await loadLearned();
    if (marked) {
      const family = collectMarkedFamily(key, info);
      mergeMarkedFamily(markedFamilies, family.lemmas, family.forms, Date.now());
    } else {
      removeMarkedFamily(key);
    }
    rebuildMarkedIndex();
    applyMarkedWords();
    await saveMarkedWords();
  }

  // 单词解释回来时，把同一个词族的新词形补进已经标记的词族
  async function enrichMarkedWord(word, info) {
    const key = markedKeyOf(word);
    if (!key) return;
    await loadMarkedWords();
    await loadLearned();
    if (!isWordMarked(key)) return;
    const family = collectMarkedFamily(key, info);
    const result = mergeMarkedFamily(markedFamilies, family.lemmas, family.forms, Date.now());
    if (!result.changed) return;
    rebuildMarkedIndex();
    applyMarkedWords();
    await saveMarkedWords();
  }

  // 旧版本只存了单个词形；加载时用已经学到的原形关系自动补全词族
  async function expandMarkedFamilies() {
    await loadMarkedWords();
    await loadLearned();
    const tokens = new Set();
    for (const family of markedFamilies.values()) {
      // 已经有词族信息的不用每次页面加载都重新扫描；只补那些还没补全的旧标记
      if (family.lemmas.size) continue;
      for (const form of family.forms) tokens.add(form);
    }
    if (!tokens.size) return;
    let changed = false;
    for (const token of tokens) {
      const family = collectMarkedFamily(token, null);
      const result = mergeMarkedFamily(markedFamilies, family.lemmas, family.forms, Date.now());
      if (result.changed) changed = true;
    }
    if (!changed) return;
    rebuildMarkedIndex();
    applyMarkedWords();
    await saveMarkedWords();
  }

  // 翻译时新学到的词形如果属于已标记词族，也存进标记数据里
  function syncLearnedFormsToMarkedFamilies(updates) {
    if (!markedLemmas.size) return;
    let changed = false;
    for (const [form] of updates) {
      const key = markedKeyOf(form);
      if (!key || !isWordMarked(key)) continue;
      const family = collectMarkedFamily(key, null);
      const result = mergeMarkedFamily(markedFamilies, family.lemmas, family.forms, Date.now());
      if (result.changed) changed = true;
    }
    if (!changed) return;
    rebuildMarkedIndex();
    applyMarkedWords();
    saveMarkedWords();
  }

  // 词表只收基础词，模型有时会把派生词本身当成原形（如 dangerously）。
  // 这里按常见后缀给出候选基础词，只有能在词表里查到的候选才会被采用。
  function derivativeCandidates(word) {
    const w = normForm(word);
    if (!/^[a-z]+$/.test(w) || w.length < 4) return [];
    const out = [];
    const add = (candidate) => {
      if (candidate && candidate !== w && candidate.length >= 2 && !out.includes(candidate)) out.push(candidate);
    };
    const addWithE = (stem) => {
      add(stem);
      add(`${stem}e`);
    };
    if (w.endsWith('ily')) add(`${w.slice(0, -3)}y`);
    if (w.endsWith('ibly')) add(`${w.slice(0, -4)}ible`);
    if (w.endsWith('ably')) add(`${w.slice(0, -4)}able`);
    if (w.endsWith('ply')) add(`${w.slice(0, -3)}ple`);
    if (w.endsWith('bly')) add(`${w.slice(0, -3)}ble`);
    if (w.endsWith('tly')) add(`${w.slice(0, -3)}tle`);
    if (w.endsWith('ally')) add(w.slice(0, -4));
    if (w.endsWith('ly')) addWithE(w.slice(0, -2));
    if (w.endsWith('lly')) add(w.slice(0, -1));
    if (w.endsWith('ness')) {
      const stem = w.slice(0, -4);
      add(stem.endsWith('i') ? `${stem.slice(0, -1)}y` : stem);
    }
    if (w.endsWith('ment')) addWithE(w.slice(0, -4));
    if (w.endsWith('ful')) {
      const stem = w.slice(0, -3);
      add(stem.endsWith('i') ? `${stem.slice(0, -1)}y` : stem);
    }
    if (w.endsWith('less')) add(w.slice(0, -4));
    if (w.endsWith('able') || w.endsWith('ible')) addWithE(w.slice(0, -4));
    return out;
  }

  function finishWordRow(wordSet, row) {
    let lemmas = (row.lemmas || []).slice();
    if (!lemmas.some((lemma) => wordSet.has(normLemma(lemma)))) {
      const seen = new Set(lemmas.map(normForm));
      const matches = derivativeCandidates(row.form).filter((lemma) => wordSet.has(lemma) && !seen.has(lemma));
      // 同一条词形可能剥出多级词根（finally → final / fin），只保留最长的那个，避免误配
      const longest = matches.length ? Math.max(...matches.map((lemma) => lemma.length)) : 0;
      const derived = matches.filter((lemma) => lemma.length === longest);
      lemmas = [...derived, ...lemmas];
    }
    return {
      form: row.form,
      lemmas,
      inList: lemmas.some((lemma) => wordSet.has(normLemma(lemma))),
    };
  }

  let wordSetPromise = null;
  function getWordSet() {
    if (!wordSetPromise) {
      wordSetPromise = fetch(chrome.runtime.getURL(WORD_LIST_FILE))
        .then((response) => {
          if (!response.ok) throw new Error('词表加载失败');
          return response.text();
        })
        .then((text) => {
          const set = new Set();
          for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
            const word = normLemma(line);
            if (word) set.add(word);
          }
          return set;
        })
        .catch((error) => {
          wordSetPromise = null;
          throw error;
        });
    }
    return wordSetPromise;
  }

  let learned = null;
  let learnedPromise = null;
  let learnedWrite = Promise.resolve();

  function readLearnedEntries(data) {
    const stored = data?.[LEARNED_KEY];
    if (!stored || stored.version !== LEARNED_VERSION) return null;
    return stored.entries && typeof stored.entries === 'object' ? stored.entries : null;
  }

  function loadLearned() {
    if (!learnedPromise) {
      learnedPromise = new Promise((resolve) => {
        chrome.storage.local.get(LEARNED_KEY, (data) => {
          const entries = readLearnedEntries(data);
          const map = new Map();
          if (entries) {
            for (const [form, entry] of Object.entries(entries)) {
              const lemmas = Array.isArray(entry?.lemmas)
                ? entry.lemmas.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
                : [];
              if (lemmas.length) map.set(normForm(form), lemmas);
            }
          }
          learned = map;
          resolve(map);
        });
      });
    }
    return learnedPromise;
  }

  function saveLearned(updates) {
    if (!updates.size) return learnedWrite;
    for (const [form, lemmas] of updates) learned.set(form, lemmas);
    syncLearnedFormsToMarkedFamilies(updates);
    learnedWrite = learnedWrite.then(() => new Promise((resolve) => {
      chrome.storage.local.get(LEARNED_KEY, (data) => {
        const entries = readLearnedEntries(data);
        const next = entries ? { ...entries } : {};
        const updatedAt = Date.now();
        for (const [form, lemmas] of updates) next[form] = { lemmas, updatedAt };
        chrome.storage.local.set({ [LEARNED_KEY]: { version: LEARNED_VERSION, entries: next } }, () => resolve());
      });
    })).catch(() => {});
    return learnedWrite;
  }

  function collectForms(texts) {
    const forms = new Map();
    for (const text of texts) {
      for (const match of text.matchAll(WORD_RE)) {
        const key = normForm(match[0]);
        if (key && !forms.has(key)) forms.set(key, { form: match[0], key });
      }
    }
    return [...forms.values()];
  }

  function asLemmaCandidates(value) {
    const items = Array.isArray(value) ? value : [value];
    const out = [];
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const lemma = item.trim();
      if (!lemma) continue;
      if (!out.some((existing) => existing.toLowerCase() === lemma.toLowerCase())) out.push(lemma);
    }
    return out;
  }

  async function lemmatizeChunk(forms) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await chatJson(`${SYSTEM_WORD_LEMMAS}\n共 ${forms.length} 个。`, JSON.stringify(forms), attempt > 0);
        const list = Array.isArray(data.lemmas) ? data.lemmas.map(asLemmaCandidates) : [];
        if (list.length === forms.length && list.every((item) => item.length)) return list;
        lastError = new Error(`返回的单词数对不上（应有 ${forms.length} 个，实际 ${list.length} 个）`);
      } catch (error) {
        lastError = error;
      }
    }

    if (forms.length > 1) {
      const mid = Math.ceil(forms.length / 2);
      const [left, right] = await Promise.all([
        lemmatizeChunk(forms.slice(0, mid)),
        lemmatizeChunk(forms.slice(mid)),
      ]);
      return [...left, ...right];
    }
    throw lastError || new Error('单词原形还原失败');
  }

  async function lookupArticleWords(texts) {
    const [wordSet] = await Promise.all([getWordSet(), loadLearned()]);
    const rows = collectForms(texts).map(({ form, key }) => {
      const cached = learned.get(key);
      return { form, key, lemmas: cached ? cached.slice() : null };
    });
    const pending = rows.filter((row) => !row.lemmas);

    for (let i = 0; i < pending.length; i += WORD_CHUNK_SIZE) {
      const batch = pending.slice(i, i + WORD_CHUNK_SIZE);
      const lemmasList = await lemmatizeChunk(batch.map((row) => row.form));
      const updates = new Map();
      batch.forEach((row, index) => {
        row.lemmas = lemmasList[index];
        updates.set(row.key, row.lemmas);
      });
      await saveLearned(updates);
    }

    return rows.map((row) => finishWordRow(wordSet, row));
  }

  // 查词弹窗用：判断单词是否在词表里，和正文标记生词走同一套判断
  async function wordInList(word) {
    const [wordSet] = await Promise.all([getWordSet(), loadLearned()]);
    const key = normForm(word);
    const cached = learned.get(key);
    if (cached) return finishWordRow(wordSet, { form: key, lemmas: cached }).inList;
    if (wordSet.has(normLemma(word))) return true;
    const rows = await lookupArticleWords([word]);
    const row = rows.find((item) => item.key === key) || rows[0];
    return row ? row.inList : null;
  }

  // ---------- 翻译一个回答或文章 ----------
  function findQuestion(container, kind = 'answer') {
    if (kind === 'article') {
      const title = document.querySelector('h1.pg-title') || document.querySelector('h1');
      return title ? title.innerText.trim() : '';
    }
    const feed = container.closest('.q-box.feed');
    const link = (feed || document).querySelector('a.question_link');
    return link ? link.innerText.trim() : '';
  }

  // 取出回答里所有「最小」的段落元素：一个元素里面还有更小的段落时，让里面的去翻译，避免重复
  function hasInnerBlock(el) {
    for (const inner of el.querySelectorAll(BLOCK_SEL)) {
      // 列表项里嵌套的子列表会各自翻译，不算重复
      if (el.tagName === 'LI' && el.contains(inner.closest('ul, ol'))) continue;
      return true;
    }
    return false;
  }

  // 列表项自己的文字（去掉里面嵌套子列表的文字）
  function ownText(el) {
    let text = el.innerText;
    for (const list of el.querySelectorAll('ul, ol')) text = text.replace(list.innerText, '');
    return text.trim();
  }

  const textOf = (block) => (block.tagName === 'LI' ? ownText(block) : block.innerText.trim());

  function getBlocks(container) {
    const blocks = [];
    for (const el of container.querySelectorAll(BLOCK_SEL)) {
      if (hasInnerBlock(el)) continue;
      if (!textOf(el)) continue;
      blocks.push(el);
    }
    // 没有段落结构的短回答：整个回答算一段
    if (!blocks.length && container.innerText.trim()) blocks.push(container);
    return blocks;
  }

  // 翻译一组段落。返回的段数对不上或被截断时先重试一次，还不行就对半拆开分别翻译
  async function translateChunk(texts) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const numbered = texts.map((text, index) => `<<${index + 1}>>\n${text}`).join('\n\n');
        const data = await chatJson(`${SYSTEM_TRANSLATE}\n共 ${texts.length} 段。`, numbered, attempt > 0);
        const list = Array.isArray(data.translation) ? data.translation.map(asText) : [];
        if (list.length === texts.length && list.every(Boolean)) return list;
        lastError = new Error(`返回的段落数对不上（应有 ${texts.length} 段，实际 ${list.length} 段）`);
      } catch (error) {
        lastError = error;
      }
    }

    if (texts.length > 1) {
      const mid = Math.ceil(texts.length / 2);
      const [left, right] = await Promise.all([
        translateChunk(texts.slice(0, mid)),
        translateChunk(texts.slice(mid)),
      ]);
      return [...left, ...right];
    }
    throw lastError || new Error('这一段翻译失败');
  }

  async function explain(question, text, kind = 'answer') {
    const system = kind === 'article' ? SYSTEM_EXPLAIN_ARTICLE : SYSTEM_EXPLAIN;
    const subject = kind === 'article' ? '文章标题' : '问题';
    const content = kind === 'article' ? '文章原文' : '回答';
    const data = await chatJson(
      system,
      `${subject}：${question || '（未知）'}\n\n${content}：\n${text.slice(0, EXPLAIN_MAX_CHARS)}`,
    );
    return {
      summary: asText(data.summary),
      explanation: asText(data.explanation),
      sentences: asList(data.sentences).map((item) => ({
        english: asText(item.english),
        chinese: asText(item.chinese),
        why: asText(item.why),
      })).filter((item) => item.english),
      phrases: asList(data.phrases).map((item) => ({
        phrase: asText(item.phrase),
        phonetic: asText(item.phonetic),
        meaning: asText(item.meaning),
      })).filter((item) => item.phrase),
    };
  }

  function parseSenses(value) {
    const items = Array.isArray(value)
      ? value
      : value && typeof value === 'object'
        ? Object.entries(value).map(([pos, meaning]) => ({ pos, meaning }))
        : [];
    return items.map((item) => {
      if (typeof item === 'string') return { pos: '', meaning: item.trim() };
      return { pos: asText(item?.pos), meaning: asText(item?.meaning) };
    }).filter((item) => item.meaning);
  }

  // 从释义里的词性标记提取 n / v / adj，用来决定本地生成哪些词形变化
  function parsePosTags(senses) {
    const tags = new Set();
    for (const sense of senses || []) {
      const pos = (sense.pos || '').toLowerCase();
      if (!pos) continue;
      if (/名词|\bnoun\b|\bn\b/.test(pos)) tags.add('n');
      if (/动词|\bverb\b|\bv\b|\bvt\.|\bvi\./.test(pos)) tags.add('v');
      if (/形容词|\badjective\b|\badj\b/.test(pos)) tags.add('adj');
    }
    return tags;
  }

  async function explainWord(word, sentence, paragraph) {
    const context =
      paragraph.length > WORD_CONTEXT_MAX_CHARS
        ? `${paragraph.slice(0, WORD_CONTEXT_MAX_CHARS)}…`
        : paragraph;
    const user =
      `单词：${word}\n所在句子：${sentence || '（未知）'}\n所在段落（供参考）：${context}`;
    const data = await chatJson(SYSTEM_WORD, user);
    const senses = parseSenses(data.senses);
    return {
      senses,
      posTags: parsePosTags(senses),
      lemma: asText(data.lemma),
      forms: parseWordForms(data.forms),
      inSentence: asText(data.inSentence),
      role: asText(data.role),
      change: asText(data.change),
    };
  }

  // 折叠的回答（带「(more)」）在页面里只有开头几段。先点开，等后面的段落渲染出来再翻译
  function expandAnswer(container) {
    return new Promise((resolve) => {
      const more = container.querySelector('.qt_read_more');
      if (!more) {
        resolve();
        return;
      }
      more.click();
      const started = Date.now();
      let last = -1;
      let stable = 0;
      const timer = setInterval(() => {
        const count = getBlocks(container).length;
        stable = count > 0 && count === last ? stable + 1 : 0;
        last = count;
        // 段落数连续三次不变算加载完，最多等 5 秒
        if (stable >= 2 || Date.now() - started > 5000) {
          clearInterval(timer);
          resolve();
        }
      }, 200);
    });
  }

  async function translateAnswer(initialContainer, kind = 'answer') {
    await expandAnswer(initialContainer);
    // 点开「(more)」时 Quora 可能把整条回答重新渲染，容器就换成页面上现在的那一个
    const head = squash(initialContainer.innerText).slice(0, 30);
    const container = initialContainer.isConnected ? initialContainer : liveContainer(initialContainer, head) || initialContainer;
    const blocks = getBlocks(container);
    // 每段用「去掉首尾空白」的文字，列表项只取它自己的文字
    const texts = blocks.map(textOf);
    const question = findQuestion(container, kind);

    const chunks = [];
    for (let i = 0; i < texts.length; i += CHUNK_SIZE) chunks.push(texts.slice(i, i + CHUNK_SIZE));

    // 单词对照只处理去重后的词形；学习表里没有的才请求大模型，翻译和讲解照常进行
    const words = lookupArticleWords(texts)
      .then((rows) => ({ rows }))
      .catch((error) => ({ error }));
    const [translations, info, wordResult] = await Promise.all([
      Promise.all(chunks.map(translateChunk)),
      explain(question, texts.join('\n\n'), kind),
      words,
    ]);
    return { container, blocks, texts, question, translations: translations.flat(), info, words: wordResult };
  }

  // ---------- 段落下方的中文 ----------
  function findZh(block) {
    if (block.tagName === 'LI') return block.querySelector(`:scope > .${ZH_CLASS}`);
    return block.nextElementSibling?.classList.contains(ZH_CLASS) ? block.nextElementSibling : null;
  }

  const squash = (text) => text.replace(/\s+/g, ' ').trim();

  // 页面上现在的回答容器：原来的容器还在就用原来的，被换掉了就按开头的一段文字找回来
  function liveContainer(container, head) {
    if (container.isConnected) return container;
    for (const candidate of document.querySelectorAll(ANSWER_SELECTOR)) {
      if (head && squash(candidate.textContent).includes(head)) return candidate;
    }
    return null;
  }

  // 等待翻译的十几秒里 Quora 可能重新渲染回答，原先记下的段落元素会失效。
  // 这时重新取段落：数量一样按顺序对应，数量不一样按文字内容对应。对不上的段落为 null
  function resolveBlocks(container, blocks, texts) {
    if (blocks.every((block) => block.isConnected)) return { container, blocks };
    const live = liveContainer(container, squash(texts[0]).slice(0, 30));
    if (!live) return { container, blocks: [] };
    const fresh = getBlocks(live);
    if (fresh.length === texts.length) return { container: live, blocks: fresh };

    const pool = new Map();
    fresh.forEach((block) => {
      const key = squash(textOf(block));
      pool.set(key, [...(pool.get(key) || []), block]);
    });
    const matched = texts.map((text) => {
      const queue = pool.get(squash(text)) || [];
      return queue.shift() || null;
    });
    return { container: live, blocks: matched };
  }

  // 把中文插到各段下面，并在每段末尾放朗读按钮。返回实际用到的容器和段落
  function insertTranslations(container, blocks, texts, translations) {
    const live = resolveBlocks(container, blocks, texts);
    live.blocks.forEach((block, index) => {
      if (!block) return;
      if (translations[index] && !findZh(block)) {
        const node = document.createElement('div');
        node.className = ZH_CLASS;
        node.textContent = translations[index];
        if (block.tagName === 'LI') {
          // 列表项里还有子列表时，中文放在它自己的文字和子列表之间
          const subList = block.querySelector('ul, ol');
          if (subList) block.insertBefore(node, subList);
          else block.appendChild(node);
        } else block.after(node);
      }
      addParagraphSpeaker(block, texts[index]);
    });
    return live;
  }

  function findContextBlock(node, fallback) {
    let el = node.parentElement;
    while (el && el !== document.body) {
      if (el.matches(CONTEXT_BLOCK_SEL)) return el;
      el = el.parentElement;
    }
    return fallback;
  }

  // 把原文里的每个单词都包成可点击的 span；不在词表里的另外加颜色
  function highlightBlock(root, unknown, options = {}) {
    if (!root) return { truncated: false };
    const skipLists = options.skipLists !== false;
    const limit = typeof options.maxWords === 'number' ? options.maxWords : Infinity;
    const controlCache = new Map();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (isSkippedTextNode(node, root, true, skipLists, true, controlCache)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    let wrapped = 0;
    for (const node of nodes) {
      if (wrapped >= limit) return { truncated: true };
      const text = node.nodeValue;
      const matches = [...text.matchAll(WORD_RE)];
      if (!matches.length) continue;
      wrapped += matches.length;
      const block = root === document.body ? findContextBlock(node, root) : root;
      const fragment = document.createDocumentFragment();
      let last = 0;
      for (const match of matches) {
        if (match.index > last) fragment.appendChild(document.createTextNode(text.slice(last, match.index)));
        const span = document.createElement('span');
        const key = normForm(match[0]);
        const classes = [WORD_CLASS];
        if (unknown.has(key)) classes.push(HL_CLASS);
        if (isWordMarked(key)) classes.push(MARKED_CLASS);
        span.className = classes.join(' ');
        span.textContent = match[0];
        wordBlocks.set(span, block);
        fragment.appendChild(span);
        last = match.index + match[0].length;
      }
      if (last < text.length) fragment.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(fragment, node);
    }
    return { truncated: false };
  }

  function markWords(blocks, words) {
    const rows = words && Array.isArray(words.rows) ? words.rows : [];
    const unknown = new Set(rows.filter((row) => !row.inList).map((row) => normForm(row.form)));
    for (const block of blocks) {
      highlightBlock(block, unknown);
      // 单词在页面加载时就已经包成 span 了，这里只更新生词颜色
      for (const span of block.querySelectorAll(`span.${WORD_CLASS}`)) {
        span.classList.toggle(HL_CLASS, unknown.has(normForm(span.textContent || '')));
      }
    }
  }

  // 页面加载时就把回答里的每个单词变成可点击的，不用等翻译
  function ensureWords(container) {
    for (const block of getBlocks(container)) highlightBlock(block, new Set());
  }

  let pageWordsTimer = null;

  // 任意网站：把正文里所有单词都包成可点击的 span。一次包不完就下一批继续
  function scanPageWords() {
    if (!document.body || pageWordsTimer) return;
    const result = highlightBlock(document.body, new Set(), {
      skipLists: false,
      maxWords: GLOBAL_WORD_BATCH,
    });
    if (result.truncated) {
      pageWordsTimer = setTimeout(() => {
        pageWordsTimer = null;
        scanPageWords();
      }, 50);
    }
  }

  function removeSpeakers(container) {
    if (!container) return;
    for (const button of container.querySelectorAll(`button.${SPEAK_BTN_CLASS}`)) button.remove();
  }

  // ---------- 讲解面板 ----------
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  const PANEL_STYLE = `
    :host { all: initial; display: block; margin: 8px 0 16px; }
    .panel {
      box-sizing: border-box;
      padding: 12px 16px 14px;
      border: 1px solid #e3e6ea;
      border-radius: 10px;
      background: #fafbfc;
      color: #282829;
      font: 15px/1.75 ${FONT};
    }
    .head { display: flex; justify-content: space-between; align-items: center; font-weight: 600; }
    .close { padding: 0; border: 0; background: none; color: #636466; font: 13px ${FONT}; cursor: pointer; }
    h4 { margin: 12px 0 4px; color: #b92b27; font-size: 14px; }
    .head + h4 { margin-top: 8px; }
    p { margin: 0; white-space: pre-wrap; word-break: break-word; }
    .sentence { padding: 6px 0; border-top: 1px dashed #e3e6ea; }
    .sentence:first-of-type { border-top: 0; }
    .en { font-weight: 600; }
    .why { color: #636466; font-size: 14px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th { padding: 3px 10px 3px 0; text-align: left; color: #636466; font-weight: 600; border-bottom: 1px solid #e3e6ea; }
    td { padding: 3px 10px 3px 0; vertical-align: top; }
    td.w { font-weight: 600; white-space: nowrap; }
    td.p { color: #636466; white-space: nowrap; }
    .yes { color: #1b7f3b; }
    .no { color: #b92b27; }
    .status { color: #636466; }
    .btn {
      margin: 8px 8px 0 0;
      padding: 6px 14px;
      border: 0;
      border-radius: 6px;
      background: #b92b27;
      color: #fff;
      font: 14px/1.4 ${FONT};
      cursor: pointer;
    }
    .chat { margin-top: 14px; padding-top: 12px; border-top: 1px solid #e3e6ea; }
    .chat h4 { margin: 0 0 6px; }
    .chat-log { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; }
    .chat-log:empty { display: none; }
    .msg {
      max-width: 88%;
      padding: 6px 10px;
      border-radius: 10px;
      font-size: 14px;
      line-height: 1.65;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .msg.user { align-self: flex-end; background: #b92b27; color: #fff; border-bottom-right-radius: 3px; }
    .msg.ai { align-self: flex-start; background: #fff; border: 1px solid #e3e6ea; border-bottom-left-radius: 3px; }
    .msg.pending { color: #636466; }
    .msg.error { color: #b92b27; }
    .composer { display: flex; gap: 8px; margin-top: 8px; }
    .composer textarea {
      flex: 1;
      min-width: 0;
      min-height: 36px;
      max-height: 160px;
      box-sizing: border-box;
      padding: 6px 10px;
      border: 1px solid #dadce0;
      border-radius: 8px;
      background: #fff;
      color: #282829;
      font: 14px/1.5 ${FONT};
      outline: none;
      resize: vertical;
    }
    .composer textarea:focus { border-color: #b92b27; }
    .composer button {
      flex: none;
      align-self: flex-end;
      margin: 0;
      padding: 6px 14px;
      border: 0;
      border-radius: 8px;
      background: #b92b27;
      color: #fff;
      font: 14px/1.4 ${FONT};
      cursor: pointer;
    }
    .composer button:disabled { opacity: 0.5; cursor: default; }
    @media (prefers-color-scheme: dark) {
      .panel { background: #1c1c1c; color: #e8eaed; border-color: #3c4043; }
      .close, .why, .status, td.p, th { color: #a8adb3; }
      th { border-bottom-color: #3c4043; }
      .yes { color: #7ec699; }
      .no { color: #ff8a82; }
      .sentence { border-top-color: #3c4043; }
      .chat { border-top-color: #3c4043; }
      .msg.ai { background: #262626; border-color: #3c4043; }
      .msg.pending { color: #a8adb3; }
      .msg.error { color: #ff8a82; }
      .composer textarea { background: #262626; color: #e8eaed; border-color: #3c4043; }
    }`;

  function createPanel(container) {
    const host = document.createElement('div');
    host.id = PANEL_ID;
    const root = host.attachShadow({ mode: 'open' });
    addStyle(root, PANEL_STYLE);
    const panel = el('div', 'panel');
    root.appendChild(panel);
    container.after(host);
    return panel;
  }

  function addSection(panel, title, text) {
    if (!text) return;
    panel.appendChild(el('h4', '', title));
    panel.appendChild(el('p', '', text));
  }

  function renderPanel(panel, info, question, text, kind = 'answer') {
    panel.textContent = '';

    const head = el('div', 'head', '中文讲解');
    const close = el('button', 'close', '收起');
    close.addEventListener('click', () => panel.getRootNode().host.dispatchEvent(new Event('ep-close')));
    head.appendChild(close);
    panel.appendChild(head);

    addSection(panel, kind === 'article' ? '这篇文章讲了什么' : '这个回答讲了什么', info.summary);
    addSection(panel, '解释', info.explanation);

    if (info.sentences.length) {
      panel.appendChild(el('h4', '', '难句'));
      for (const item of info.sentences) {
        const row = el('div', 'sentence');
        row.appendChild(el('p', 'en', item.english));
        row.appendChild(el('p', '', item.chinese));
        row.appendChild(el('p', 'why', item.why));
        panel.appendChild(row);
      }
    }

    if (info.phrases.length) {
      panel.appendChild(el('h4', '', '短语'));
      const table = el('table');
      for (const item of info.phrases) {
        const tr = el('tr');
        tr.appendChild(el('td', 'w', item.phrase));
        tr.appendChild(el('td', 'p', item.phonetic));
        tr.appendChild(el('td', '', item.meaning));
        table.appendChild(tr);
      }
      panel.appendChild(table);
    }

    if (!info.summary && !info.explanation) {
      panel.appendChild(el('p', 'status', '没有生成讲解，请点上方按钮重试。'));
    }

    renderChat(panel, info, question, text, kind);
  }

  function chatContext(info, question, text, kind = 'answer') {
    const lines = kind === 'article'
      ? [
          `文章标题：${question || '（未知）'}`,
          `英文文章：\n${text.slice(0, EXPLAIN_MAX_CHARS)}`,
        ]
      : [
          `问题：${question || '（未知）'}`,
          `英文回答：\n${text.slice(0, EXPLAIN_MAX_CHARS)}`,
        ];
    const extra = [];
    if (info.summary) extra.push(`概括：${info.summary}`);
    if (info.explanation) extra.push(`解释：${info.explanation}`);
    for (const item of info.sentences) {
      extra.push(`难句：${item.english}\n中文：${item.chinese}\n难点：${item.why}`);
    }
    if (info.phrases.length) {
      extra.push(`短语：${info.phrases.map((item) => `${item.phrase} ${item.phonetic} ${item.meaning}`).join('；')}`);
    }
    if (extra.length) lines.push(`中文讲解：\n${extra.join('\n')}`);
    const system = kind === 'article' ? SYSTEM_CHAT_ARTICLE : SYSTEM_CHAT;
    return `${system}\n\n${lines.join('\n\n')}`;
  }

  function renderChat(panel, info, question, text, kind = 'answer') {
    const chat = el('div', 'chat');
    chat.appendChild(el('h4', '', '追问 AI'));

    const log = el('div', 'chat-log');
    const form = el('form', 'composer');
    const input = document.createElement('textarea');
    input.rows = 1;
    input.placeholder = '还有什么不懂的？直接问我';
    input.setAttribute('aria-label', '向 AI 追问');
    const button = el('button', '', '发送');
    button.type = 'submit';

    const system = chatContext(info, question, text, kind);
    const history = [];
    let busy = false;

    const scrollToBottom = () => { log.scrollTop = log.scrollHeight; };

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const content = input.value.trim();
      if (!content || busy) return;

      busy = true;
      button.disabled = true;
      input.disabled = true;
      input.value = '';
      log.appendChild(el('div', 'msg user', content));
      history.push({ role: 'user', content });
      const reply = el('div', 'msg ai pending', '思考中…');
      log.appendChild(reply);
      scrollToBottom();

      try {
        const answer = await fetchChat([{ role: 'system', content: system }, ...history]);
        reply.classList.remove('pending');
        reply.textContent = answer;
        history.push({ role: 'assistant', content: answer });
      } catch (error) {
        reply.classList.remove('pending');
        reply.classList.add('error');
        reply.textContent =
          error.message === 'NO_KEY'
            ? '还没有填写 API Key，请先到扩展设置里填写。'
            : `出错了：${error.message || '未知错误'}`;
        history.pop();
      } finally {
        busy = false;
        button.disabled = false;
        input.disabled = false;
        input.focus();
        scrollToBottom();
      }
    });

    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey) return;
      // 中文输入法选词时按回车不算发送
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      form.requestSubmit();
    });

    form.append(input, button);
    chat.append(log, form);
    panel.appendChild(chat);
  }

  function setPanelLoading(panel) {
    panel.textContent = '';
    panel.appendChild(el('p', 'status', '正在翻译、生成讲解、标记原文中的生词并整理常用短语，通常需要十几秒…'));
  }

  function renderError(panel, error) {
    panel.textContent = '';

    if (error && error.message === 'NO_KEY') {
      panel.appendChild(el('p', 'status', '还没有填写 API Key。'));
      const button = el('button', 'btn', '去设置');
      // 网页脚本不能直接打开插件设置页，发消息给后台脚本代为打开
      button.addEventListener('click', () => chrome.runtime.sendMessage('open-options'));
      panel.appendChild(button);
      return;
    }

    panel.appendChild(el('p', 'status', `出错了：${(error && error.message) || '未知错误'}`));
    const button = el('button', 'btn', '重试');
    button.addEventListener('click', () => panel.getRootNode().host.dispatchEvent(new Event('ep-retry')));
    panel.appendChild(button);
  }

  // ---------- 回答 / 文章上方的按钮 ----------
  const BAR_STYLE = `
    :host { all: initial; display: block; margin: 0 0 8px; }
    .btn {
      padding: 4px 12px;
      border: 1px solid #b92b27;
      border-radius: 999px;
      background: #fff;
      color: #b92b27;
      font: 13px/1.5 ${FONT};
      cursor: pointer;
    }
    .btn:hover { background: #b92b27; color: #fff; }
    @media (prefers-color-scheme: dark) {
      .btn { background: #1c1c1c; color: #ff8a82; border-color: #ff8a82; }
      .btn:hover { background: #ff8a82; color: #1c1c1c; }
    }`;

  function addStyle(root, css) {
    const style = document.createElement('style');
    style.textContent = css;
    root.appendChild(style);
  }

  // ---------- 点词查义 ----------
  const SENTENCE_SEGMENTER =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter('en', { granularity: 'sentence' })
      : null;

  function classTokens(el) {
    const className = typeof el.className === 'string' ? el.className : el.getAttribute('class') || '';
    return className ? className.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean) : [];
  }

  // 文字短、里面没有块级内容的元素才可能是按钮；整段回答（比如带 pointer 光标的回答容器）不算
  function isSmallControl(el) {
    if (el.querySelector(CONTROL_BLOCK_SEL)) return false;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return !!text && text.length <= CONTROL_MAX_TEXT;
  }

  // 不是 <button>/<a> 的按钮：有 pointer 光标、onclick、可聚焦，或者类名一看就是按钮
  function isCustomControl(el) {
    // 插件自己包出来的单词 span 也有 pointer 光标，不能把它当成按钮
    if (el.classList.contains(WORD_CLASS) || el.classList.contains(HL_CLASS)) return false;
    if (!isSmallControl(el)) return false;
    if (el.hasAttribute('onclick')) return true;
    if (el.hasAttribute('tabindex') && el.tabIndex >= 0) return true;
    if (el.hasAttribute('aria-expanded') || el.hasAttribute('aria-haspopup')) return true;
    const tokens = classTokens(el);
    if (tokens.some((token) => CONTROL_TOKENS.has(token))) return true;
    const cursor = getComputedStyle(el).cursor;
    if (cursor !== 'pointer' && cursor !== 'hand') return false;
    if (tokens.some((token) => POINTER_TOKENS.has(token))) return true;
    const parent = el.parentElement;
    return !parent || getComputedStyle(parent).cursor !== cursor;
  }

  function isInteractiveElement(el, cache = null) {
    if (cache && cache.has(el)) return cache.get(el);
    const role = el.getAttribute('role');
    const roleName = role ? role.trim().toLowerCase() : '';
    const interactive =
      INTERACTIVE_TAGS.has(el.tagName) ||
      el.isContentEditable ||
      el.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
      (roleName && INTERACTIVE_ROLES.has(roleName)) ||
      isCustomControl(el);
    if (cache) cache.set(el, interactive);
    return interactive;
  }

  function isSkippedTextNode(node, root, skipWords, skipLists = true, skipInteractive = false, controlCache = null) {
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (el.classList.contains(ZH_CLASS)) return true;
      if (el.classList.contains(SPEAK_BTN_CLASS)) return true;
      if (skipWords && (el.classList.contains(WORD_CLASS) || el.classList.contains(HL_CLASS))) return true;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return true;
      if (skipLists && (tag === 'UL' || tag === 'OL')) return true;
      if (skipInteractive && isInteractiveElement(el, controlCache)) return true;
      if (el === root) break;
    }
    return false;
  }

  function firstTextNode(node) {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    return walker.nextNode();
  }

  function sentenceBounds(text, offset) {
    let start = 0;
    let end = text.length;
    let found = false;
    if (SENTENCE_SEGMENTER) {
      for (const part of SENTENCE_SEGMENTER.segment(text)) {
        const partStart = part.index;
        const partEnd = partStart + part.segment.length;
        if (offset >= partStart && offset < partEnd) {
          start = partStart;
          end = partEnd;
          found = true;
          break;
        }
      }
    }
    if (!found) {
      const boundary = /[.!?]+["')\]]*(?=\s|$)/g;
      let match;
      while ((match = boundary.exec(text))) {
        const matchEnd = match.index + match[0].length;
        if (matchEnd <= offset) start = matchEnd;
        else {
          end = matchEnd;
          break;
        }
      }
    }
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    return { start, end };
  }

  // ---------- 朗读 ----------
  // 朗读只走豆包语音合成 3.0（Seed TTS），没有其他语音来源
  let ttsSession = 0;
  let ttsButton = null;
  let ttsAudio = null;
  let ttsFinish = null;
  // 已合成的朗读音频：文本 -> dataUrl，页面刷新或关闭前一直保留，重复点击直接播放
  const ttsAudioCache = new Map();
  // 同一段文本正在请求中的 Promise，避免同时重复请求
  const ttsAudioPending = new Map();

  function speakerIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const cone = document.createElementNS(NS, 'path');
    cone.setAttribute('d', 'M4 9v6h4l5 4V5L8 9H4z');
    cone.setAttribute('fill', 'currentColor');
    cone.setAttribute('stroke', 'none');
    const wave1 = document.createElementNS(NS, 'path');
    wave1.setAttribute('d', 'M16 8.5a5 5 0 0 1 0 7');
    const wave2 = document.createElementNS(NS, 'path');
    wave2.setAttribute('d', 'M18.5 6a8.5 8.5 0 0 1 0 12');
    svg.appendChild(cone);
    svg.appendChild(wave1);
    svg.appendChild(wave2);
    return svg;
  }

  function makeSpeakButton(text, label, className = SPEAK_BTN_CLASS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.dataset.title = `朗读${label}`;
    button.title = button.dataset.title;
    button.setAttribute('aria-label', button.dataset.title);
    button.appendChild(speakerIcon());
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      speakText(text, button);
    });
    return button;
  }

  function markSpeaking(button, speaking) {
    if (!button) return;
    button.classList.toggle('playing', speaking);
    button.title = speaking ? '点击停止' : button.dataset.title || '';
    button.setAttribute('aria-label', button.title);
  }

  function stopSpeech() {
    ttsSession++;
    const audio = ttsAudio;
    ttsAudio = null;
    if (audio) {
      try {
        audio.pause();
      } catch (_) {
        // 忽略停止音频时的错误
      }
      audio.src = '';
    }
    const finish = ttsFinish;
    ttsFinish = null;
    if (finish) finish(false);
    if (ttsButton) {
      markSpeaking(ttsButton, false);
      ttsButton = null;
    }
  }

  // 通过后台脚本请求朗读音频，避免网页的跨域限制
  function requestTtsAudio(payload, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(null), timeoutMs);
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError || !response || !response.ok || !response.dataUrl) {
            const reason = (response && response.error) || (chrome.runtime.lastError && chrome.runtime.lastError.message);
            if (reason) console.warn('[Quora 阅读助手] 发音失败：', reason);
            finish(null);
            return;
          }
          finish(response.dataUrl);
        });
      } catch (error) {
        console.warn('[Quora 阅读助手] 发音请求出错：', error);
        finish(null);
      }
    });
  }

  function pickSeedVoice() {
    const chosen = typeof settings.ttsVoice === 'string' ? settings.ttsVoice.trim() : '';
    if (chosen) return chosen;
    return typeof globalThis.epPickSeedVoice === 'function' ? globalThis.epPickSeedVoice() : '';
  }

  function playAudioUrl(dataUrl) {
    return new Promise((resolve) => {
      const audio = new Audio(dataUrl);
      ttsAudio = audio;
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (ttsFinish === finish) ttsFinish = null;
        if (ttsAudio === audio) ttsAudio = null;
        resolve(!!ok);
      };
      ttsFinish = finish;
      audio.addEventListener('ended', () => finish(true));
      audio.addEventListener('error', () => finish(false));
      const played = audio.play();
      if (played && typeof played.catch === 'function') played.catch(() => finish(false));
    });
  }

  function getSeedAudio(text, seedVoice) {
    const cached = ttsAudioCache.get(text);
    if (cached) return Promise.resolve(cached);
    const pending = ttsAudioPending.get(text);
    if (pending) return pending;
    const request = requestTtsAudio(
      { type: 'ep-seed-tts', text, voice: seedVoice || '' },
      30000,
    )
      .then((dataUrl) => {
        if (dataUrl) ttsAudioCache.set(text, dataUrl);
        return dataUrl;
      })
      .finally(() => {
        if (ttsAudioPending.get(text) === request) ttsAudioPending.delete(text);
      });
    ttsAudioPending.set(text, request);
    return request;
  }

  async function playSeedAudio(text, session, seedVoice) {
    const dataUrl = await getSeedAudio(text, seedVoice);
    if (session !== ttsSession || !dataUrl) return;
    await playAudioUrl(dataUrl);
  }

  function speakText(text, button) {
    if (!button || !text) return;
    const same = ttsButton === button;
    stopSpeech();
    if (same) return;
    const source = squash(text);
    if (!source) return;
    const seedVoice = pickSeedVoice();
    const session = ttsSession;
    ttsButton = button;
    markSpeaking(button, true);
    const finish = () => {
      if (session !== ttsSession || ttsButton !== button) return;
      markSpeaking(button, false);
      ttsButton = null;
    };
    playSeedAudio(source, session, seedVoice).then(finish, finish);
  }

  function addParagraphSpeaker(block, text) {
    if (!block || !text || !text.trim()) return;
    if (block.querySelector(`:scope > .${SPEAK_BTN_CLASS}`)) return;
    const button = makeSpeakButton(text, '本段');
    if (block.tagName === 'LI') {
      // 列表项有子列表时，喇叭放在它自己文字的末尾、子列表之前
      const subList = block.querySelector('ul, ol');
      if (subList) block.insertBefore(button, subList);
      else block.appendChild(button);
    } else {
      block.appendChild(button);
    }
  }

  function collectWordContext(block, span) {
    const target = firstTextNode(span);
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return isSkippedTextNode(node, block, false)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    let text = '';
    let offset = -1;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node === target) offset = text.length;
      text += node.nodeValue || '';
    }
    if (offset < 0) offset = 0;
    const bounds = sentenceBounds(text, offset);
    let paragraph = text;
    if (text.length > WORD_CONTEXT_MAX_CHARS) {
      const start = Math.max(
        0,
        Math.min(
          offset - Math.floor(WORD_CONTEXT_MAX_CHARS / 2),
          text.length - WORD_CONTEXT_MAX_CHARS,
        ),
      );
      paragraph = text.slice(start, start + WORD_CONTEXT_MAX_CHARS);
    }
    return {
      sentence: text.slice(bounds.start, bounds.end),
      wordOffset: Math.max(0, offset - bounds.start),
      wordLength: span.textContent.length,
      paragraph,
    };
  }

  const WORD_POPUP_STYLE = `
    :host {
      all: initial;
      position: fixed;
      top: 76px;
      right: 16px;
      z-index: 2147483647;
      display: block;
      width: min(380px, calc(100vw - 32px));
      font: 15px/1.75 ${FONT};
      color: #282829;
    }
    .card {
      box-sizing: border-box;
      max-height: calc(100vh - 100px);
      overflow-y: auto;
      padding: 14px 16px 16px;
      border: 1px solid #e3e6ea;
      border-radius: 12px;
      background: #fff;
      color: #282829;
      font: 15px/1.75 ${FONT};
      box-shadow: 0 8px 30px rgba(0, 0, 0, 0.18);
    }
    .head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .title { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .word { font-size: 19px; font-weight: 700; line-height: 1.3; word-break: break-word; }
    .word.unknown { color: #c2410c; }
    .speak {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 2px;
      border: 0;
      border-radius: 6px;
      background: none;
      color: #636466;
      cursor: pointer;
    }
    .speak:hover, .speak.playing { background: rgba(185, 43, 39, 0.1); color: #b92b27; }
    .speak svg { display: block; width: 16px; height: 16px; }
    .mark {
      flex: none;
      padding: 1px 8px;
      border: 1px solid #c7ccd4;
      border-radius: 999px;
      background: none;
      color: #636466;
      font: 13px/1.5 ${FONT};
      cursor: pointer;
    }
    .mark:hover { background: rgba(185, 43, 39, 0.1); border-color: #b92b27; color: #b92b27; }
    .mark.marked { background: rgba(27, 127, 59, 0.1); border-color: #1b7f3b; color: #1b7f3b; }
    .close {
      flex: none;
      padding: 0;
      border: 0;
      background: none;
      color: #636466;
      font: 13px ${FONT};
      cursor: pointer;
    }
    .ctx {
      display: flex;
      align-items: flex-start;
      gap: 6px;
      margin: 8px 0 0;
      padding: 8px 10px;
      border-radius: 8px;
      background: #f5f6f8;
      color: #5f6b7a;
      font-size: 14px;
      line-height: 1.65;
    }
    .ctx-text { flex: 1; min-width: 0; }
    .ctx mark {
      padding: 0 2px;
      border-radius: 3px;
      background: rgba(185, 43, 39, 0.15);
      color: inherit;
      font-weight: 600;
    }
    h4 { margin: 12px 0 4px; color: #b92b27; font-size: 14px; }
    p { margin: 0; white-space: pre-wrap; word-break: break-word; }
    .senses { margin: 0; padding: 0; list-style: none; }
    .senses li { padding: 2px 0; }
    .pos { margin-right: 6px; color: #636466; font-style: italic; }
    .status { color: #636466; }
    .btn {
      margin: 8px 8px 0 0;
      padding: 6px 14px;
      border: 0;
      border-radius: 6px;
      background: #b92b27;
      color: #fff;
      font: 14px/1.4 ${FONT};
      cursor: pointer;
    }
    @media (prefers-color-scheme: dark) {
      .card { background: #1c1c1c; color: #e8eaed; border-color: #3c4043; }
      .word.unknown { color: #ffb86b; }
      .close, .ctx, .pos, .status, .speak { color: #a8adb3; }
      .speak:hover, .speak.playing { background: rgba(255, 138, 130, 0.18); color: #ff8a82; }
      .mark { color: #a8adb3; border-color: #5f6368; }
      .mark:hover { background: rgba(255, 138, 130, 0.18); border-color: #ff8a82; color: #ff8a82; }
      .mark.marked { background: rgba(126, 198, 153, 0.16); border-color: #7ec699; color: #7ec699; }
      .ctx { background: #262626; }
      .ctx mark { background: rgba(255, 138, 130, 0.25); }
    }`;

  let wordPopupHost = null;
  let wordRequestId = 0;

  function closeWordPopup() {
    wordRequestId++;
    stopSpeech();
    if (wordPopupHost) {
      wordPopupHost.remove();
      wordPopupHost = null;
    }
  }

  function appendWordMark(container, sentence, wordOffset, wordLength) {
    const start = Math.max(0, Math.min(wordOffset, sentence.length));
    const end = Math.max(start, Math.min(start + wordLength, sentence.length));
    if (end <= start) {
      container.textContent = sentence;
      return;
    }
    if (start > 0) container.appendChild(document.createTextNode(sentence.slice(0, start)));
    container.appendChild(el('mark', '', sentence.slice(start, end)));
    if (end < sentence.length) container.appendChild(document.createTextNode(sentence.slice(end)));
  }

  function renderWordInfo(body, result, retry) {
    body.textContent = '';
    body.appendChild(el('h4', '', '所有含义'));
    if (result.senses.length) {
      const list = el('ul', 'senses');
      for (const sense of result.senses) {
        const item = el('li');
        if (sense.pos) item.appendChild(el('span', 'pos', sense.pos));
        item.appendChild(document.createTextNode(sense.meaning));
        list.appendChild(item);
      }
      body.appendChild(list);
    } else {
      body.appendChild(el('p', 'status', '没有返回含义。'));
    }
    addSection(body, '本句中的意思', result.inSentence);
    addSection(body, '本句中的作用与价值', result.role);
    addSection(body, '含义变化', result.change);
    if (!result.inSentence && !result.role && !result.change) {
      body.appendChild(el('p', 'status', '没有生成单词解释。'));
      const button = el('button', 'btn', '重试');
      button.addEventListener('click', retry);
      body.appendChild(button);
    }
  }

  function loadWordInfo(body, word, context, requestId, loadInfo) {
    body.textContent = '';
    body.appendChild(el('p', 'status', '正在查询单词…'));
    (loadInfo ? loadInfo() : explainWord(word, context.sentence, context.paragraph))
      .then((result) => {
        if (requestId !== wordRequestId || !body.isConnected) return;
        renderWordInfo(body, result, () => {
          loadWordInfo(body, word, context, ++wordRequestId, loadInfo);
        });
      })
      .catch((error) => {
        if (requestId !== wordRequestId || !body.isConnected) return;
        body.textContent = '';
        if (error && error.message === 'NO_KEY') {
          body.appendChild(el('p', 'status', '还没有填写 API Key。'));
          const button = el('button', 'btn', '去设置');
          button.addEventListener('click', () => chrome.runtime.sendMessage('open-options'));
          body.appendChild(button);
          return;
        }
        body.appendChild(el('p', 'status', `查询失败：${(error && error.message) || '未知错误'}`));
        const button = el('button', 'btn', '重试');
        button.addEventListener('click', () => {
          loadWordInfo(body, word, context, ++wordRequestId, loadInfo);
        });
        body.appendChild(button);
      });
  }

  function showWordPopup(word, context) {
    const requestId = ++wordRequestId;
    stopSpeech();
    if (wordPopupHost) wordPopupHost.remove();

    // 同一个单词只请求一次；返回结果里带词族信息，标记后也能补全词族
    let wordInfo = null;
    let infoPromise = null;
    const loadInfo = () => {
      if (!infoPromise) {
        infoPromise = explainWord(word, context.sentence, context.paragraph);
        infoPromise
          .then((result) => {
            wordInfo = result;
            enrichMarkedWord(word, result);
          })
          .catch(() => {
            infoPromise = null;
          });
      }
      return infoPromise;
    };

    const host = document.createElement('div');
    host.id = WORD_POPUP_ID;
    const root = host.attachShadow({ mode: 'open' });
    addStyle(root, WORD_POPUP_STYLE);
    const card = el('div', 'card');
    root.appendChild(card);
    document.body.appendChild(host);
    wordPopupHost = host;

    const head = el('div', 'head');
    const title = el('div', 'title');
    const wordEl = el('div', 'word', word);
    title.appendChild(wordEl);
    title.appendChild(makeSpeakButton(word, '单词', 'speak'));
    const mark = el('button', 'mark', '标记');
    mark.type = 'button';
    const syncMark = () => {
      const marked = isWordMarked(word);
      mark.textContent = marked ? '已标记' : '标记';
      mark.classList.toggle('marked', marked);
      mark.title = marked ? '取消标记，同族词形恢复正常颜色' : '标记这个词族，同族词形在所有网页都显示为绿色';
      mark.setAttribute('aria-label', mark.title);
    };
    mark.addEventListener('click', async () => {
      const next = !isWordMarked(word);
      await setWordMarked(word, next, wordInfo);
      // 标记和查词结果可能同时到达，这里用最新结果再补一次词族
      if (next && wordInfo) await enrichMarkedWord(word, wordInfo);
      syncMark();
    });
    syncMark();
    title.appendChild(mark);
    head.appendChild(title);
    const close = el('button', 'close', '关闭');
    close.addEventListener('click', closeWordPopup);
    head.appendChild(close);
    card.appendChild(head);

    if (context.sentence) {
      const line = el('div', 'ctx');
      const sentence = el('span', 'ctx-text');
      appendWordMark(sentence, context.sentence, context.wordOffset, context.wordLength);
      line.appendChild(sentence);
      line.appendChild(makeSpeakButton(context.sentence, '句子', 'speak'));
      card.appendChild(line);
    }

    const body = el('div', 'body');
    card.appendChild(body);
    loadWordInfo(body, word, context, requestId, loadInfo);
    wordInList(word)
      .then((inList) => {
        if (requestId !== wordRequestId || !host.isConnected || inList !== false) return;
        wordEl.classList.add('unknown');
      })
      .catch(() => {});
  }

  function onWordClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const span = target.closest(`span.${WORD_CLASS}`);
    if (!span) return;
    const block = wordBlocks.get(span);
    if (!block) return;
    event.preventDefault();
    event.stopPropagation();
    const word = span.textContent.trim();
    if (!word) return;
    showWordPopup(word, collectWordContext(block, span));
  }

  // ---------- 悬停单词时，鼠标右上角弹出「查词」小图标 ----------
  const HINT_STYLE = `
    .hint {
      position: absolute;
      left: 0;
      top: 0;
      display: flex;
      align-items: center;
      gap: 6px;
      box-sizing: border-box;
      height: 34px;
      padding: 3px 11px 3px 3px;
      border-radius: 999px;
      background: linear-gradient(135deg, rgba(34, 21, 25, 0.97), rgba(108, 22, 19, 0.97));
      box-shadow:
        0 8px 22px rgba(120, 20, 15, 0.35),
        0 2px 6px rgba(0, 0, 0, 0.28),
        inset 0 0 0 1px rgba(255, 255, 255, 0.14);
      color: #fff;
      font: 600 12px/1 ${FONT};
      letter-spacing: 0.5px;
      white-space: nowrap;
      pointer-events: none;
      opacity: 0;
      transform: translateY(6px) scale(0.55) rotate(-8deg);
      transform-origin: 0 100%;
      transition: opacity 0.12s ease-out, transform 0.22s cubic-bezier(0.18, 1.5, 0.35, 1);
      will-change: transform, opacity;
    }
    .hint::after {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: 999px;
      background: linear-gradient(110deg, transparent 32%, rgba(255, 255, 255, 0.38) 50%, transparent 68%)
        0 0 / 250% 100% no-repeat;
      opacity: 0;
      pointer-events: none;
    }
    .hint.show {
      opacity: 1;
      transform: translateY(0) scale(1) rotate(0);
    }
    .hint.show::after {
      opacity: 1;
      animation: ep-hint-sheen 0.85s ease-out 0.08s;
    }
    .icon {
      position: relative;
      display: grid;
      place-items: center;
      flex: none;
      width: 28px;
      height: 28px;
    }
    .icon::before {
      content: '';
      position: absolute;
      inset: -3px;
      border-radius: 50%;
      background: conic-gradient(
        from 0deg,
        rgba(255, 209, 102, 0),
        #ffd166 25%,
        #ff6a4a 50%,
        rgba(255, 106, 74, 0) 75%,
        rgba(255, 209, 102, 0)
      );
      filter: blur(0.4px);
      animation: ep-hint-spin 1.15s linear infinite;
    }
    .disc {
      position: relative;
      z-index: 1;
      display: grid;
      place-items: center;
      width: 28px;
      height: 28px;
      border-radius: 50%;
      background: radial-gradient(circle at 32% 26%, #ff9a76, #e2452f 55%, #9d1a14);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.3), 0 0 12px rgba(255, 96, 64, 0.65);
      color: #fff;
      animation: ep-hint-throb 1.15s ease-in-out infinite;
    }
    .disc svg {
      display: block;
      width: 18px;
      height: 18px;
    }
    .spark {
      position: absolute;
      z-index: 2;
      width: 9px;
      height: 9px;
      color: #ffe39b;
      filter: drop-shadow(0 0 3px rgba(255, 200, 90, 0.9));
      animation: ep-hint-twinkle 1s ease-in-out infinite;
    }
    .spark svg {
      display: block;
      width: 100%;
      height: 100%;
    }
    .spark.s1 {
      right: -3px;
      top: -5px;
    }
    .spark.s2 {
      left: -5px;
      bottom: -4px;
      width: 6px;
      height: 6px;
      animation-delay: 0.3s;
    }
    .label {
      padding-right: 2px;
    }
    @keyframes ep-hint-spin {
      to { transform: rotate(360deg); }
    }
    @keyframes ep-hint-throb {
      0%, 100% {
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.3), 0 0 8px rgba(255, 96, 64, 0.5);
      }
      50% {
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.45), 0 0 16px rgba(255, 120, 80, 0.95);
      }
    }
    @keyframes ep-hint-twinkle {
      0%, 100% { opacity: 0.25; transform: scale(0.55) rotate(0deg); }
      50% { opacity: 1; transform: scale(1.15) rotate(35deg); }
    }
    @keyframes ep-hint-sheen {
      from { background-position: 180% 0; }
      to { background-position: -80% 0; }
    }
    @media (prefers-reduced-motion: reduce) {
      .hint { transition: none; transform: none; }
      .hint.show { transform: none; }
      .hint.show::after,
      .icon::before,
      .disc,
      .spark {
        animation: none !important;
      }
      .hint.show::after { opacity: 0; }
    }`;

  let wordHintHost = null;
  let wordHintBox = null;
  let wordHintSpan = null;
  let wordHintTimer = 0;

  // 只有点击后会弹出单词翻译的 span 才提示；链接、按钮等一律不提示
  function translatableWord(span) {
    if (!span || !span.isConnected || !wordBlocks.has(span)) return false;
    for (let node = span; node; node = node.parentElement) {
      if (isInteractiveElement(node)) return false;
    }
    return true;
  }

  function hintTarget(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== 'function') return null;
    const span = target.closest(`span.${WORD_CLASS}`);
    return translatableWord(span) ? span : null;
  }

  function makeStar() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', 'M12 1.8l1.9 6.9 6.9 1.9-6.9 1.9L12 19.4l-1.9-6.9-6.9-1.9 6.9-1.9z');
    svg.appendChild(path);
    return svg;
  }

  function makeHintIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const lens = document.createElementNS(NS, 'circle');
    lens.setAttribute('cx', '10.5');
    lens.setAttribute('cy', '10.5');
    lens.setAttribute('r', '6.2');
    const handle = document.createElementNS(NS, 'path');
    handle.setAttribute('d', 'M15.2 15.2 21 21');
    const letter = document.createElementNS(NS, 'text');
    letter.setAttribute('x', '10.5');
    letter.setAttribute('y', '13.5');
    letter.setAttribute('text-anchor', 'middle');
    letter.setAttribute('font-size', '8.5');
    letter.setAttribute('font-weight', '700');
    letter.setAttribute('font-family', 'Arial, Helvetica, sans-serif');
    letter.setAttribute('fill', 'currentColor');
    letter.setAttribute('stroke', 'none');
    letter.textContent = 'A';
    svg.append(lens, handle, letter);
    return svg;
  }

  function ensureWordHint() {
    if (wordHintHost) return wordHintHost;
    const host = document.createElement('div');
    host.id = WORD_HINT_ID;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'all:initial;position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;' +
      'pointer-events:none;z-index:2147483647;transform:translate3d(-9999px,-9999px,0);will-change:transform;';
    const root = host.attachShadow({ mode: 'open' });
    addStyle(root, HINT_STYLE);

    const box = el('div', 'hint');
    const icon = el('span', 'icon');
    const spark1 = el('span', 'spark s1');
    spark1.appendChild(makeStar());
    const spark2 = el('span', 'spark s2');
    spark2.appendChild(makeStar());
    const disc = el('span', 'disc');
    disc.appendChild(makeHintIcon());
    icon.append(spark1, spark2, disc);
    box.append(icon, el('span', 'label', '查词'));
    root.appendChild(box);
    document.documentElement.appendChild(host);
    wordHintHost = host;
    wordHintBox = box;
    return host;
  }

  // 图标放在鼠标右上方；靠近窗口右边或上边时自动换到另一侧
  function placeWordHint(x, y) {
    if (!wordHintHost) return;
    const width = wordHintBox.offsetWidth || 80;
    const height = wordHintBox.offsetHeight || 34;
    const gap = 12;
    let left = x + gap + 2;
    if (left + width > window.innerWidth - 6) left = x - gap - width;
    let top = y - gap - height;
    if (top < 6) top = y + gap + 2;
    wordHintHost.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }

  function showWordHint(span, x, y) {
    ensureWordHint();
    clearTimeout(wordHintTimer);
    wordHintSpan = span;
    wordHintHost.style.visibility = 'visible';
    placeWordHint(x, y);
    wordHintBox.classList.add('show');
  }

  function hideWordHint() {
    if (!wordHintHost || !wordHintSpan) return;
    wordHintSpan = null;
    wordHintBox.classList.remove('show');
    clearTimeout(wordHintTimer);
    wordHintTimer = setTimeout(() => {
      if (!wordHintSpan) wordHintHost.style.visibility = 'hidden';
    }, 180);
  }

  function onHintOver(event) {
    if (event.pointerType && event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
    const span = hintTarget(event);
    if (span) showWordHint(span, event.clientX, event.clientY);
  }

  function onHintOut(event) {
    if (!wordHintSpan) return;
    if (hintTarget(event) !== wordHintSpan) return;
    if (hintTarget(event.relatedTarget) === wordHintSpan) return;
    hideWordHint();
  }

  function onHintMove(event) {
    if (!wordHintSpan) return;
    if (event.pointerType && event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
    if (!wordHintSpan.isConnected) {
      hideWordHint();
      return;
    }
    placeWordHint(event.clientX, event.clientY);
  }

  document.addEventListener('pointerover', onHintOver, true);
  document.addEventListener('pointerout', onHintOut, true);
  document.addEventListener('pointermove', onHintMove, { capture: true, passive: true });
  document.addEventListener('pointerdown', hideWordHint, true);
  window.addEventListener('scroll', hideWordHint, true);
  window.addEventListener('blur', hideWordHint);

  function ensureBar(initialContainer, options = {}) {
    const kind = options.kind === 'article' ? 'article' : 'answer';
    let container = initialContainer;
    const bar = document.createElement('div');
    bar.id = BAR_ID;
    const root = bar.attachShadow({ mode: 'open' });
    addStyle(root, BAR_STYLE);
    const button = document.createElement('button');
    button.className = 'btn';
    button.textContent = LABEL_SHOW;
    root.appendChild(button);

    let panel = null;
    let blocks = [];
    let busy = false;

    const hide = () => {
      stopSpeech();
      if (panel) {
        panel.getRootNode().host.remove();
        panel = null;
      }
      blocks.forEach((block) => block && findZh(block)?.remove());
      blocks = [];
      removeSpeakers(container);
      button.textContent = LABEL_SHOW;
    };

    const run = async () => {
      if (busy) return;
      busy = true;
      button.textContent = '翻译中…';
      panel = createPanel(container);
      setPanelLoading(panel);
      try {
        const result = await translateAnswer(container, kind);
        const placed = insertTranslations(result.container, result.blocks, result.texts, result.translations);
        blocks = placed.blocks;
        markWords(blocks, result.words);
        // 点开「(more)」时 Quora 可能把整条回答重新渲染，按钮和面板跟着搬到新的回答旁
        if (placed.container !== container) {
          container = placed.container;
          // 新的回答旁可能已经多了一个新按钮，去掉，避免一个回答出现两个按钮
          if (container.previousElementSibling?.id === BAR_ID) container.previousElementSibling.remove();
          container.before(bar);
          container.after(panel.getRootNode().host);
        }
        renderPanel(panel, result.info, result.question, result.texts.join('\n\n'), kind);
        button.textContent = '收起中文';
      } catch (error) {
        renderError(panel, error);
        button.textContent = LABEL_SHOW;
      } finally {
        busy = false;
      }
    };

    const host = () => panel.getRootNode().host;
    button.addEventListener('click', () => (panel ? hide() : run()));
    bar.addEventListener('ep-close', hide);
    bar.addEventListener('ep-retry', () => {
      if (panel) {
        host().remove();
        panel = null;
      }
      run();
    });

    container.before(bar);
  }

  // ---------- 每条评论的翻译按钮和朗读喇叭 ----------
  const COMMENT_STYLE = `
    :host { all: initial; display: block; margin: 4px 0 8px; }
    .row { display: flex; align-items: center; gap: 4px; }
    .btn {
      padding: 2px 10px;
      border: 1px solid #b92b27;
      border-radius: 999px;
      background: #fff;
      color: #b92b27;
      font: 12px/1.5 ${FONT};
      cursor: pointer;
    }
    .btn:hover { background: #b92b27; color: #fff; }
    .btn:disabled { opacity: 0.5; cursor: default; }
    .ep-speak {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 2px;
      border: 0;
      border-radius: 6px;
      background: none;
      color: #636466;
      cursor: pointer;
    }
    .ep-speak:hover, .ep-speak.playing {
      background: rgba(185, 43, 39, 0.1);
      color: #b92b27;
    }
    .ep-speak svg { display: block; width: 16px; height: 16px; }
    .zh {
      margin: 4px 0 0;
      padding: 6px 10px;
      border-left: 3px solid #b92b27;
      border-radius: 0 6px 6px 0;
      background: rgba(185, 43, 39, 0.07);
      color: #5f6b7a;
      font: 14px/1.7 ${FONT};
      white-space: pre-wrap;
      word-break: break-word;
    }
    .zh.error { color: #b92b27; }
    .zh[hidden] { display: none; }
    @media (prefers-color-scheme: dark) {
      .btn { background: #1c1c1c; color: #ff8a82; border-color: #ff8a82; }
      .btn:hover { background: #ff8a82; color: #1c1c1c; }
      .ep-speak { color: #a8adb3; }
      .ep-speak:hover, .ep-speak.playing {
        background: rgba(255, 138, 130, 0.18);
        color: #ff8a82;
      }
      .zh { background: rgba(185, 43, 39, 0.18); color: #b8c0cc; }
      .zh.error { color: #ff8a82; }
    }`;

  // 评论正文是内容区里文字所在的 q-text 直接子元素，排在头部和操作栏之间
  function findCommentBody(box) {
    let body = null;
    for (const child of box.children) {
      if (!child.classList.contains('q-text')) continue;
      if (!(child.innerText || '').trim()) continue;
      body = child;
    }
    if (body) return body;

    // 兜底：有些版本正文外层没有 q-text，取操作栏前一个有文字的兄弟
    const actionBar = [...box.children].reverse().find((child) => child.querySelector('button'));
    if (!actionBar) return null;
    let sibling = actionBar.previousElementSibling;
    while (sibling && (sibling.classList.contains(COMMENT_HOST_CLASS) || sibling.classList.contains(ZH_CLASS))) {
      sibling = sibling.previousElementSibling;
    }
    if (sibling && !sibling.querySelector('button') && (sibling.innerText || '').trim()) return sibling;
    return null;
  }

  function findCommentTarget(box) {
    const body = findCommentBody(box);
    if (!body) return null;
    // 必须存在评论操作栏（点赞、回复等按钮），避免误伤其他布局里的同名容器
    const hasActionBar = [...box.children].some(
      (child) => child !== body && !child.classList.contains(COMMENT_HOST_CLASS) && child.querySelector('button'),
    );
    return hasActionBar ? body : null;
  }

  function ensureCommentUI(box) {
    const body = findCommentTarget(box);
    if (!body) return;
    const text = (body.innerText || '').trim();
    if (!text) return;

    // 评论正文的每个单词也做成可点击的
    highlightBlock(body, new Set());

    const existing = box.querySelector(`:scope > .${COMMENT_HOST_CLASS}`);
    if (existing && existing.__epText === text && existing.previousElementSibling === body) return;
    for (const stale of box.querySelectorAll(`:scope > .${COMMENT_HOST_CLASS}`)) stale.remove();

    const host = document.createElement('div');
    host.className = COMMENT_HOST_CLASS;
    host.__epText = text;
    const root = host.attachShadow({ mode: 'open' });
    addStyle(root, COMMENT_STYLE);

    const row = el('div', 'row');
    const translate = el('button', 'btn', '中文翻译');
    translate.type = 'button';
    translate.title = '翻译这条评论';
    const speak = makeSpeakButton(text, '评论');
    row.append(translate, speak);

    const zh = el('div', 'zh');
    zh.hidden = true;
    root.append(row, zh);

    let busy = false;
    let showing = false;
    translate.addEventListener('click', async () => {
      if (busy) return;
      if (showing) {
        showing = false;
        zh.hidden = true;
        translate.textContent = '中文翻译';
        translate.title = '翻译这条评论';
        return;
      }

      busy = true;
      translate.disabled = true;
      translate.textContent = '翻译中…';
      zh.hidden = false;
      zh.className = 'zh';
      zh.textContent = '正在翻译…';
      try {
        const [translation] = await translateChunk([text]);
        if (!host.isConnected) return;
        zh.textContent = translation;
        showing = true;
        translate.textContent = '收起中文';
        translate.title = '隐藏中文翻译';
      } catch (error) {
        if (!host.isConnected) return;
        zh.className = 'zh error';
        zh.textContent =
          error && error.message === 'NO_KEY'
            ? '还没有填写 API Key，请先到扩展设置里填写。'
            : `翻译失败：${(error && error.message) || '未知错误'}`;
        translate.textContent = '重试';
        translate.title = '重试翻译';
      } finally {
        busy = false;
        if (host.isConnected) translate.disabled = false;
      }
    });

    body.after(host);
  }

  function scanComments() {
    for (const box of document.querySelectorAll(COMMENT_BOX_SEL)) ensureCommentUI(box);
  }

  // ---------- VOA 文章：正文上方也放翻译按钮 ----------
  function scanVoaArticles() {
    for (const container of document.querySelectorAll(VOA_ARTICLE_SELECTOR)) {
      if (!container.innerText.trim()) continue;
      ensureWords(container);
      const bar = container.previousElementSibling;
      if (bar?.id === BAR_ID) continue;
      ensureBar(container, { kind: 'article' });
    }
  }

  // ---------- 扫描页面上的回答（信息流会不断加载新内容）----------
  window.addEventListener('click', onWordClick, true);

  // 启动时加载已标记的词族；其他页面、标签页改了标记也立即同步过来
  loadMarkedWords().then(() => {
    chrome.storage.local.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes || !changes[MARKED_KEY]) return;
      setMarkedFamilies(changes[MARKED_KEY].newValue);
      applyMarkedWords();
    });
  });
  expandMarkedFamilies().then(() => applyMarkedWords());

  function scan() {
    for (const container of document.querySelectorAll(ANSWER_SELECTOR)) {
      if (!container.innerText.trim()) continue;
      ensureWords(container);
      const bar = container.previousElementSibling;
      if (bar?.id === BAR_ID) continue;
      ensureBar(container);
    }
    scanVoaArticles();
    scanComments();
    scanPageWords();
  }

  let scanTimer = null;
  new MutationObserver(() => {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 600);
  }).observe(document.body, { childList: true, subtree: true });

  scan();
})();
