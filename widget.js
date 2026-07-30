// ============================================================
// SamBarista Widget Module
// Основной код виджета. Управляется загрузчиком SamBarista Loader.
// ============================================================

// --- НАСТРОЙКИ КЛИЕНТОВ ---
const CLIENTS = {
  kesclinic: {
    automatId: 2,
    billingDay: 10,
    profitPerCup: 33,
    countStart: "26.07.2026"
  },

  rahat: {
    automatId: 1,
    billingDay: 15,
    profitPerCup: 40,
    countStart: "01.07.2026"
  }
  
  // Сюда можно добавлять новых клиентов без обновления Loader.js
};

/**
 * Основная точка входа, вызываемая загрузчиком.
 * @param {Object} userConfig - локальные учетные данные пользователя ({ login, password })
 */
async function run(userConfig) {
  const login = userConfig.login;
  const password = userConfig.password;

  const client = CLIENTS[login];
  if (!client) {
    throw new Error(`Клиент "${login}" не найден в конфигурации widget.js. Пожалуйста, добавьте его в словарь CLIENTS.`);
  }

  const AUTOMAT_ID = client.automatId;
  const BILLING_DAY = client.billingDay;
  const PROFIT_PER_CUP = client.profitPerCup;
  const COUNT_START = client.countStart;

  const EPHOR_BASE = "https://erp.ephor.online";
  const EPHOR_API = "2.0";
  const EPHOR_LOGIN = login;
  const EPHOR_PASSWORD = password;
  const EPHOR_TIME_ZONE = new Date().getTimezoneOffset() / 60;

  // --- Вспомогательные функции ---
  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function formatAmount(amount) {
    const n = Math.round(Number(amount) || 0);
    return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  }

  function parseEphorNumber(value) {
    if (typeof value === "number") return value;
    const normalized = String(value || "")
      .replace(/\s/g, "")
      .replace(",", ".")
      .replace(/[^0-9.-]/g, "");
    return Number(normalized) || 0;
  }

  function cupsWord(n) {
    const abs = Math.abs(n) % 100;
    const d = abs % 10;
    if (abs > 10 && abs < 20) return "стаканов";
    if (d === 1) return "стакан";
    if (d >= 2 && d <= 4) return "стакана";
    return "стаканов";
  }

  function parseDMY(str) {
    const [d, m, y] = str.split(".").map((x) => parseInt(x, 10));
    return new Date(y, m - 1, d);
  }

  function toYMD(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function toShort(date) {
    const yy = String(date.getFullYear()).slice(-2);
    return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${yy}`;
  }

  function startOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
  }

  function addDays(date, days) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    d.setDate(d.getDate() + days);
    return d;
  }

  function nextBillingAfter(start, billingDay) {
    const s = startOfDay(start);
    let candidate = new Date(s.getFullYear(), s.getMonth(), billingDay);
    if (candidate.getTime() <= s.getTime()) {
      candidate = new Date(s.getFullYear(), s.getMonth() + 1, billingDay);
    }
    return candidate;
  }

  function getCurrentPeriod(countStart, today, billingDay) {
    const start = startOfDay(countStart);
    const now = startOfDay(today);
    const firstBoundary = nextBillingAfter(start, billingDay);

    if (now.getTime() < firstBoundary.getTime()) {
      return { from: start, to: firstBoundary, index: 1 };
    }

    let periodFrom = firstBoundary;
    let periodTo = nextBillingAfter(periodFrom, billingDay);
    let index = 2;

    while (now.getTime() >= periodTo.getTime()) {
      periodFrom = periodTo;
      periodTo = nextBillingAfter(periodFrom, billingDay);
      index += 1;
    }

    return { from: periodFrom, to: periodTo, index };
  }

  function getElapsedPeriodDays(period, today) {
    const from = startOfDay(period.from);
    const todayStart = startOfDay(today);
    const lastCountedDay = todayStart.getTime() < period.to.getTime()
      ? todayStart
      : addDays(period.to, -1);

    if (lastCountedDay.getTime() < from.getTime()) return 0;
    return Math.floor((lastCountedDay.getTime() - from.getTime()) / 86400000) + 1;
  }

  function formatUpdateTime(date) {
    return `${toShort(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function extractPhpSessId(response) {
    if (!response) return null;
    if (response.cookies && response.cookies.PHPSESSID) {
      const c = response.cookies.PHPSESSID;
      return typeof c === "string" ? c : (c.value || null);
    }
    const headers = response.headers || {};
    const setCookie = headers["Set-Cookie"] || headers["set-cookie"] || "";
    const m = String(setCookie).match(/PHPSESSID=([^;,\s]+)/i);
    return m ? m[1] : null;
  }

  async function ephorLogin() {
    const req = new Request(
      `${EPHOR_BASE}/api/${EPHOR_API}/Auth.php?action=Login&_dc=${Date.now()}`
    );
    req.method = "POST";
    req.timeoutInterval = 15;
    req.headers = { "Content-Type": "application/json" };
    req.body = JSON.stringify({
      login: EPHOR_LOGIN,
      password: EPHOR_PASSWORD,
      time_zone: EPHOR_TIME_ZONE
    });
    const data = await req.loadJSON();
    if (!data || !data.success) throw new Error("Ephor login failed");
    return extractPhpSessId(req.response);
  }

  async function fetchProductSales(sessionId, dateFrom, dateTo) {
    const filters = [
      { property: "date_from", value: `${toYMD(dateFrom)} 00:00:00` },
      { property: "date_to", value: `${toYMD(dateTo)} 23:59:59` },
      { property: "automat_id", value: AUTOMAT_ID }
    ];
    const qs = [
      "action=Read",
      `_dc=${Date.now()}`,
      "start=0",
      "limit=1000",
      `filter=${encodeURIComponent(JSON.stringify(filters))}`
    ].join("&");

    const req = new Request(
      `${EPHOR_BASE}/api/${EPHOR_API}/report/sale/product/json.php?${qs}`
    );
    req.timeoutInterval = 20;
    if (sessionId) req.headers = { Cookie: `PHPSESSID=${sessionId}` };
    const data = await req.loadJSON();
    if (!data || !data.success) throw new Error("Ephor product report failed");

    let cups = 0;
    let amount = 0;
    for (const row of data.data || []) {
      cups += parseEphorNumber(row.vend_num);
      amount += parseEphorNumber(row.vend_val);
    }
    return { cups: Math.round(cups), amount: Math.round(amount) };
  }

  function symbolImage(name, size) {
    const symbol = SFSymbol.named(name);
    symbol.applyFont(Font.boldSystemFont(size));
    return symbol.image;
  }

  function innerWidth() {
    const screenW = Device.screenSize().width;
    const approxWidgetW = Math.min(364, Math.max(300, screenW - 40));
    return approxWidgetW - PAD * 2;
  }

  function fillCard(stack, bg) {
    stack.backgroundColor = bg;
    stack.cornerRadius = 12;
    stack.layoutVertically();
    stack.setPadding(8, 9, 8, 9);
  }

  async function createWidget() {
    const widget = new ListWidget();
    widget.setPadding(PAD, PAD, PAD, PAD);
    widget.backgroundColor = C.bgBottom;

    const gradient = new LinearGradient();
    gradient.colors = [C.bgTop, C.bgBottom];
    gradient.locations = [0, 1];
    gradient.startPoint = new Point(0.5, 0);
    gradient.endPoint = new Point(0.5, 1);
    widget.backgroundGradient = gradient;

    const now = new Date();
    const countStart = parseDMY(COUNT_START);
    const period = getCurrentPeriod(countStart, now, BILLING_DAY);
    const elapsedPeriodDays = getElapsedPeriodDays(period, now);

    let today = { cups: 0, amount: 0 };
    let periodSales = { cups: 0, amount: 0 };
    let errorText = null;

    try {
      const sid = await ephorLogin();
      today = await fetchProductSales(sid, startOfDay(now), now);
      periodSales = await fetchProductSales(sid, period.from, now);
    } catch (e) {
      console.error(e);
      errorText = "Нет сети 🥲";
    }

    const avgCups = elapsedPeriodDays > 0 ? Math.round(periodSales.cups / elapsedPeriodDays) : 0;
    const rent = periodSales.cups * PROFIT_PER_CUP;

    const contentW = innerWidth();
    const rightW = contentW - LEFT_W - GAP;
    const sideH = Math.floor((TOP_H - GAP) / 2);

    // ===== HEADER =====
    const header = widget.addStack();
    header.layoutHorizontally();
    header.centerAlignContent();
    header.size = new Size(contentW, HEADER_H);

    try {
      const logo = header.addImage(symbolImage("cup.and.saucer.fill", 11));
      logo.imageSize = new Size(12, 12);
      logo.tintColor = C.coffee;
      header.addSpacer(4);
    } catch (_) {}

    const brand = header.addText("SamBarista");
    brand.font = Font.boldSystemFont(12);
    brand.textColor = C.coffee;

    const dot = header.addText(" · ");
    dot.font = Font.systemFont(11);
    dot.textColor = C.muted;

    const clientNameMap = {
      kesclinic: "KES Clinic",
      rahat: "Rahat"
    };
    const displayName = clientNameMap[login] || (login.charAt(0).toUpperCase() + login.slice(1));
    const clinic = header.addText(displayName);
    clinic.font = Font.mediumSystemFont(12);
    clinic.textColor = C.soft;

    header.addSpacer();

    try {
      const clock = header.addImage(symbolImage("clock.fill", 9));
      clock.imageSize = new Size(9, 9);
      clock.tintColor = C.muted;
      header.addSpacer(3);
    } catch (_) {}
    const timeTxt = header.addText(formatUpdateTime(now));
    timeTxt.font = Font.mediumSystemFont(10);
    timeTxt.textColor = C.muted;
    timeTxt.rightAlignText();

    widget.addSpacer(GAP);

    if (errorText) {
      const err = widget.addText(errorText);
      err.font = Font.boldSystemFont(14);
      err.textColor = new Color("#FF6B6B");
    } else {
      // ===== TOP ROW =====
      const top = widget.addStack();
      top.layoutHorizontally();
      top.size = new Size(contentW, TOP_H);

      // --- Сегодня ---
      const left = top.addStack();
      left.size = new Size(LEFT_W, TOP_H);
      fillCard(left, new Color("#E0B588", 0.16));
      left.centerAlignContent();

      const todayTop = left.addStack();
      todayTop.layoutHorizontally();
      todayTop.centerAlignContent();
      try {
        const hi = todayTop.addImage(symbolImage("sun.max.fill", 11));
        hi.imageSize = new Size(12, 12);
        hi.tintColor = C.today;
        todayTop.addSpacer(4);
      } catch (_) {}
      const todayLabel = todayTop.addText("Сегодня");
      todayLabel.font = Font.boldSystemFont(13);
      todayLabel.textColor = C.today;

      left.addSpacer(4);

      const todayNum = left.addText(String(today.cups));
      todayNum.font = Font.boldSystemFont(30);
      todayNum.textColor = C.white;
      todayNum.lineLimit = 1;
      todayNum.minimumScaleFactor = 0.65;

      const todayWord = left.addText(cupsWord(today.cups));
      todayWord.font = Font.boldSystemFont(13);
      todayWord.textColor = C.white;
      todayWord.lineLimit = 1;
      todayWord.minimumScaleFactor = 0.75;

      top.addSpacer(GAP);

      // --- Правая колонка ---
      const right = top.addStack();
      right.layoutVertically();
      right.size = new Size(rightW, TOP_H);

      const avgCard = right.addStack();
      avgCard.size = new Size(rightW, sideH);
      fillCard(avgCard, C.card);

      const avgTop = avgCard.addStack();
      avgTop.layoutHorizontally();
      avgTop.centerAlignContent();
      try {
        const ai = avgTop.addImage(symbolImage("chart.line.uptrend.xyaxis", 11));
        ai.imageSize = new Size(12, 12);
        ai.tintColor = C.green;
        avgTop.addSpacer(5);
      } catch (_) {}
      const avgTitle = avgTop.addText("В среднем за день");
      avgTitle.font = Font.mediumSystemFont(11);
      avgTitle.textColor = C.green;

      avgCard.addSpacer(3);
      const avgVal = avgCard.addText(`~${avgCups} ${cupsWord(avgCups)} в день`);
      avgVal.font = Font.boldSystemFont(17);
      avgVal.textColor = C.white;
      avgVal.lineLimit = 1;
      avgVal.minimumScaleFactor = 0.7;

      right.addSpacer(GAP);

      const rentCard = right.addStack();
      rentCard.size = new Size(rightW, sideH);
      fillCard(rentCard, C.card);

      const rentTop = rentCard.addStack();
      rentTop.layoutHorizontally();
      rentTop.centerAlignContent();
      try {
        const ri = rentTop.addImage(symbolImage("building.2.fill", 11));
        ri.imageSize = new Size(12, 12);
        ri.tintColor = C.profit;
        rentTop.addSpacer(5);
      } catch (_) {}
      const rentTitle = rentTop.addText("Арендная плата составит:");
      rentTitle.font = Font.mediumSystemFont(11);
      rentTitle.textColor = C.profit;

      rentCard.addSpacer(3);
      const rentVal = rentCard.addText(`${formatAmount(rent)} ₸`);
      rentVal.font = Font.boldSystemFont(17);
      rentVal.textColor = C.white;
      rentVal.lineLimit = 1;
      rentVal.minimumScaleFactor = 0.7;

      widget.addSpacer(GAP);

      // ===== BOTTOM =====
      const periodCard = widget.addStack();
      periodCard.size = new Size(contentW, PERIOD_H);
      fillCard(periodCard, C.card);

      const periodTop = periodCard.addStack();
      periodTop.layoutHorizontally();
      periodTop.centerAlignContent();
      try {
        const pi = periodTop.addImage(symbolImage("calendar", 11));
        pi.imageSize = new Size(12, 12);
        pi.tintColor = C.accent;
        periodTop.addSpacer(5);
      } catch (_) {}
      const periodTitle = periodTop.addText(
        `Продано в период с ${toShort(period.from)} по ${toShort(period.to)}`
      );
      periodTitle.font = Font.mediumSystemFont(15);
      periodTitle.textColor = C.accent;
      periodTitle.lineLimit = 1;
      periodTitle.minimumScaleFactor = 0.65;

      periodCard.addSpacer(3);

      const periodValue = periodCard.addText(
        `${periodSales.cups} ${cupsWord(periodSales.cups)}`
      );
      periodValue.font = Font.boldSystemFont(20);
      periodValue.textColor = C.white;
      periodValue.lineLimit = 1;
      periodValue.minimumScaleFactor = 0.7;
    }

    // iOS refresh request - 1 min (60 seconds)
    widget.refreshAfterDate = new Date(Date.now() + 60 * 1000);
    return widget;
  }

  // Геометрия и цвета
  const PAD = 16;
  const GAP = 4;
  const HEADER_H = 18;
  const TOP_H = 75;
  const PERIOD_H = 45;
  const LEFT_W = 120;

  const C = {
    bgTop: new Color("#2A211C"),
    bgBottom: new Color("#120E0C"),
    card: new Color("#FFFFFF", 0.08),
    white: new Color("#F7F2EC"),
    muted: new Color("#9A8F86"),
    soft: new Color("#CBBBAE"),
    coffee: new Color("#E0B588"),
    accent: new Color("#D4A574"),
    today: new Color("#F2D2A2"),
    green: new Color("#8FCB8F"),
    profit: new Color("#E8C07A")
  };

  const w = await createWidget();
  if (config.runsInWidget) {
    Script.setWidget(w);
  } else {
    await w.presentMedium();
  }
}

module.exports = { run };
