const DEMO_DRESSES = [
  {
    id: "demo-white",
    title: "月光缎面主纱（演示）",
    category: "WEDDING_DRESS",
    cityCode: "330100",
    cityName: "杭州",
    sizeLabels: ["M"],
    coverUrl: "/images/white-gown.webp",
    cleaningCapFen: 12800,
    depositFen: 20000,
    currency: "CNY",
    acceptingRequests: false,
    availabilityLabel: "在线演示 · 暂不开放申请",
    archived: false,
    owner: { nickname: "演示衣主·白", completedCount: 0, joinedAt: "2026-01-01T00:00:00.000Z" },
    revisionId: "demo-white-revision",
    photos: ["/images/white-gown.webp", "/images/hero.webp"],
    story: "这是一件用于展示网站页面的演示礼服。当前页面展示的衣物、衣主和尺寸资料均为示例，不代表真实库存。",
    measurements: { bustCm: 86, waistCm: 68, lengthCm: 150, heightMinCm: 158, heightMaxCm: 172, adjustable: true },
    condition: { purchaseYear: 2023, priorUseCount: 1, conditionLevel: "EXCELLENT", hasDefects: false },
    accessories: [{ key: "veil", name: "头纱", quantity: 1, condition: "完好" }],
    cleaningInstructions: "干洗，避免高温熨烫蕾丝部分。",
    deliveryMethods: ["SHIPPING", "SAME_CITY"],
    agreedValueFen: 100000,
  },
  {
    id: "demo-red",
    title: "锦绣如意嫁衣（演示）",
    category: "CHINESE_BRIDAL",
    cityCode: "320500",
    cityName: "苏州",
    sizeLabels: ["M", "L"],
    coverUrl: "/images/red-gown.webp",
    cleaningCapFen: 9800,
    depositFen: 50000,
    currency: "CNY",
    acceptingRequests: false,
    availabilityLabel: "在线演示 · 暂不开放申请",
    archived: false,
    owner: { nickname: "演示衣主·红", completedCount: 0, joinedAt: "2026-01-01T00:00:00.000Z" },
    revisionId: "demo-red-revision",
    photos: ["/images/red-gown.webp"],
    story: "这是一件用于展示中式礼服详情页的示例资料，不代表真实库存或真实出借者。",
    measurements: { bustCm: 90, waistCm: 72, lengthCm: 145, heightMinCm: 160, heightMaxCm: 175, adjustable: true },
    condition: { purchaseYear: 2022, priorUseCount: 1, conditionLevel: "EXCELLENT", hasDefects: false },
    accessories: [{ key: "veil", name: "披帛", quantity: 1, condition: "完好" }],
    cleaningInstructions: "请由专业洗护人员按礼服材质处理。",
    deliveryMethods: ["SHIPPING", "SAME_CITY"],
    agreedValueFen: 180000,
  },
  {
    id: "demo-champagne",
    title: "香槟花影礼服（演示）",
    category: "TOAST_DRESS",
    cityCode: "310100",
    cityName: "上海",
    sizeLabels: ["S", "M", "L"],
    coverUrl: "/images/champagne-gown.webp",
    cleaningCapFen: 8800,
    depositFen: 0,
    currency: "CNY",
    acceptingRequests: false,
    availabilityLabel: "在线演示 · 暂不开放申请",
    archived: false,
    owner: { nickname: "演示衣主·香", completedCount: 0, joinedAt: "2026-01-01T00:00:00.000Z" },
    revisionId: "demo-champagne-revision",
    photos: ["/images/champagne-gown.webp"],
    story: "这是一件用于展示敬酒礼服详情页的示例资料，不代表真实库存或真实出借者。",
    measurements: { bustCm: 84, waistCm: 66, lengthCm: 128, heightMinCm: 155, heightMaxCm: 170, adjustable: true },
    condition: { purchaseYear: 2024, priorUseCount: 1, conditionLevel: "EXCELLENT", hasDefects: false },
    accessories: [],
    cleaningInstructions: "请由专业洗护人员按礼服材质处理。",
    deliveryMethods: ["SHIPPING", "SAME_CITY"],
    agreedValueFen: 60000,
  },
];

const HOW_IT_WORKS = [
  { step: 1, title: "找到心仪嫁衣", body: "查看实测尺寸、衣况和档期，选择适合自己的那一件。" },
  { step: 2, title: "提交借用申请", body: "告知婚期与尺寸，和衣主确认交接方式及费用，申请通过后再支付。" },
  { step: 3, title: "穿上它，去幸福", body: "收到后核对衣况与配件，安心迎接属于你的日子。" },
  { step: 4, title: "归还，继续传递", body: "按约定寄回，检查并清洗后，等待下一场幸福。" },
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function envelope(data) {
  return json({ data, meta: { requestId: "public-demo", serverTime: new Date().toISOString() } });
}

function detail(dress) {
  return {
    ...dress,
    photos: dress.photos.map((url, index) => ({ id: `${dress.id}-photo-${index + 1}`, url, alt: `${dress.title} 示例图片 ${index + 1}` })),
    policyVersion: "demo",
    canApply: false,
    requiresLogin: true,
    demoOnly: true,
    unavailableReason: null,
  };
}

function demoApi(request, url) {
  const path = url.pathname.replace(/^\/api\/v1/, "");
  if (request.method === "GET" && path === "/home") {
    return envelope({
      featuredDresses: DEMO_DRESSES,
      publicConfig: {
        currency: "CNY",
        depositTiersFen: [0, 20000, 50000],
        maxCleaningCapFen: 30000,
        maxAgreedValueFen: 200000,
        minBookingLeadDays: 14,
        maxBookingLeadDays: 180,
        maxUseDays: 7,
        standardShippingPayer: "OWNER",
        policyVersion: "demo",
        contact: null,
        announcement: null,
        operationsPaused: true,
        pauseMessage: "在线演示仅供浏览，不开放注册、借用申请或付款。",
        paymentsMode: "demo",
      },
      howItWorks: HOW_IT_WORKS,
      today: new Date().toISOString().slice(0, 10),
    });
  }

  if (request.method === "GET" && path === "/dresses") {
    const filters = Object.fromEntries(url.searchParams);
    let dresses = [...DEMO_DRESSES];
    if (filters.q) dresses = dresses.filter((d) => `${d.title} ${d.story}`.includes(filters.q));
    if (filters.category) dresses = dresses.filter((d) => d.category === filters.category);
    if (filters.cityCode) dresses = dresses.filter((d) => d.cityCode === filters.cityCode);
    if (filters.size) dresses = dresses.filter((d) => d.sizeLabels.includes(filters.size));
    if (filters.depositFen !== undefined) dresses = dresses.filter((d) => d.depositFen === Number(filters.depositFen));
    if (filters.maxCleaningFen !== undefined) dresses = dresses.filter((d) => d.cleaningCapFen <= Number(filters.maxCleaningFen));
    if (filters.deliveryMethod) dresses = dresses.filter((d) => d.deliveryMethods.includes(filters.deliveryMethod));
    if (filters.sort === "cleaning_asc") dresses.sort((a, b) => a.cleaningCapFen - b.cleaningCapFen);
    return envelope({ items: dresses.map((d) => ({ ...d, isFavorite: false })), nextCursor: null, appliedFilters: filters });
  }

  const dressMatch = path.match(/^\/dresses\/([^/]+)$/);
  if (request.method === "GET" && dressMatch) {
    const dress = DEMO_DRESSES.find((item) => item.id === decodeURIComponent(dressMatch[1]));
    return dress ? envelope(detail(dress)) : json({ error: { code: "RESOURCE_NOT_FOUND", message: "没有找到这件演示礼服。" } }, 404);
  }

  const availabilityMatch = path.match(/^\/dresses\/([^/]+)\/availability$/);
  if (request.method === "GET" && availabilityMatch) {
    const dress = DEMO_DRESSES.find((item) => item.id === decodeURIComponent(availabilityMatch[1]));
    if (!dress) return json({ error: { code: "RESOURCE_NOT_FOUND", message: "没有找到这件演示礼服。" } }, 404);
    return envelope({
      dressId: dress.id,
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
      serverTime: new Date().toISOString(),
      ruleVersion: "demo",
      disabledRanges: [],
      acceptingRequests: false,
      demoOnly: true,
      demoOnlyMessage: "这是演示档期；当前不接受真实借用申请。",
    });
  }

  if (request.method === "GET" && path === "/me") {
    return json({ error: { code: "AUTH_REQUIRED", message: "演示站不开放登录。" } }, 401);
  }

  return json(
    { error: { code: "DEMO_READ_ONLY", message: "这是只读演示站，不开放登录、提交申请、上传或付款。" } },
    503,
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/v1/")) return demoApi(request, url);

    const response = await env.ASSETS.fetch(request);
    const acceptsHtml = request.headers.get("accept")?.includes("text/html");

    if (response.status !== 404 || !acceptsHtml || !["GET", "HEAD"].includes(request.method)) {
      return response;
    }

    const indexUrl = new URL(request.url);
    indexUrl.pathname = "/index.html";
    indexUrl.search = "";
    return env.ASSETS.fetch(new Request(indexUrl, request));
  },
};
