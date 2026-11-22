(() => {
  "use strict";

  const ROOT_ID = "ldxp-edge-filter-root";
  const API_URL = "/merchantApi/MyParent/searchGoodsList";
  const LOGICAL_FETCH_PAGE_SIZE = 50;
  const MAX_API_FETCH_SIZE = 500;
  const MAX_FETCH_PAGES = 500;
  const FETCH_PAGE_INTERVAL_MS = 1000;
  const FETCH_PAGE_RETRY_DELAYS_MS = [1000, 1000, 1000];
  const RECOGNIZED_HOSTS = new Set(["wzyp.cn", "pay.ldxp.cn", "www.ldxp.cn"]);
  const EXTENSION_VERSION = chrome.runtime.getManifest().version;
  const MINI_WIDTH = 62;
  const MINI_HEIGHT = 62;
  const VIEWPORT_GAP = 8;
  const AUTO_MINI_RIGHT = 16;
  const AUTO_MINI_TOP = 96;

  if (document.getElementById(ROOT_ID)) {
    return;
  }

  if (!RECOGNIZED_HOSTS.has(location.hostname)) {
    return;
  }

  const state = {
    raw: [],
    filtered: [],
    currentPage: 1,
    pageSize: 10,
    loading: false,
    abortController: null,
    lastSummary: "",
    connect: {
      visible: false,
      item: null,
      categories: [],
      loading: false,
      submitting: false,
      error: "",
      form: null
    },
    detail: {
      visible: false,
      item: null
    }
  };

  const asText = (value) => (value === undefined || value === null ? "" : String(value));

  const normalizeSearchText = (value) => asText(value).trim().toLocaleLowerCase();

  const asNumber = (value, fallback = null) => {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    const match = asText(value).replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : fallback;
  };

  const money = (value) => {
    const num = asNumber(value, NaN);
    if (!Number.isFinite(num)) {
      return "-";
    }
    return num.toFixed(2).replace(/\.00$/, "");
  };

  const escapeHtml = (value) =>
    asText(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const normalizeToken = (raw) => {
    if (!raw) {
      return "";
    }
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "string") {
        return parsed.trim();
      }
      const candidates = [
        parsed.value,
        parsed.token,
        parsed.access_token,
        parsed.accessToken,
        parsed.data?.value,
        parsed.data?.token,
        parsed.data?.access_token,
        parsed.data?.accessToken,
        parsed.data?.data?.token,
        parsed.data?.data?.access_token,
        parsed.data?.data?.accessToken
      ];
      const token = candidates.find((value) => typeof value === "string" && value.trim());
      return token ? token.trim() : "";
    } catch (_) {
      return raw.trim();
    }
  };

  const getToken = () => {
    const keys = ["auth-token", "Merchant-Token", "merchant-token", "token", "Authorization"];
    const storages = [];
    try {
      storages.push(localStorage);
    } catch (_) {
      // Ignore storage access failures and let the cookie session authenticate the request.
    }
    try {
      storages.push(sessionStorage);
    } catch (_) {
      // Ignore storage access failures and let the cookie session authenticate the request.
    }
    for (const key of keys) {
      for (const storage of storages) {
        try {
          const value = storage.getItem(key);
          if (value) {
            const token = normalizeToken(value);
            if (token) {
              return token;
            }
          }
        } catch (_) {
          // Storage access can fail when the page has restricted storage access.
        }
      }
    }
    return "";
  };

  const getProductId = (item) => item.id ?? item.goods_key ?? "";
  const getProductTitle = (item) => item.name || "";
  const getMerchant = (item) => item.user?.nickname || "";
  const getCategory = (item) => item.category?.name || "";
  const getCategorySearchText = getCategory;
  const getMerchantSearchText = getMerchant;

  const getItemSearchText = (item) =>
    [
      getProductTitle(item),
      getMerchantSearchText(item),
      getCategorySearchText(item),
      getProductId(item)
    ].join(" ");

  const getImage = (item) =>
    item.image || item.cover || item.thumb || "";

  const getStock = (item) => asNumber(item.stock_count, null);

  const getSales = (item) =>
    asNumber(item.sale_num ?? item.sales, null);

  const getSalePrice = (item) =>
    asNumber(item.price, null);

  const getCostPrice = (item) => {
    const direct = asNumber(item.cost_price, null);
    if (direct !== null && direct >= 0) {
      return direct;
    }

    const limited = asNumber(item.agent_price_limit, null);
    if (limited !== null && limited >= 0) {
      return limited;
    }

    const levels = ["agent_price1", "agent_price2", "agent_price3"]
      .map((key) => asNumber(item[key], NaN))
      .filter((num) => Number.isFinite(num) && num >= 0);
    return levels.length ? Math.min(...levels) : null;
  };

  const getStatusLabel = (item) => {
    const numeric = asNumber(item.status, null);
    if (Number.isFinite(numeric)) {
      if (numeric === 1) {
        return "正常";
      }
      if (numeric === 0) {
        return "未上架";
      }
    }
    return "-";
  };

  const getStatusKind = (item) => {
    const numeric = asNumber(item.status, null);
    if (Number.isFinite(numeric)) {
      return numeric === 1 ? "normal" : "off";
    }
    return "unknown";
  };

  const getConnectedKind = (item) => {
    return item.child ? "linked" : "unlinked";
  };

  const getConnectedLabel = (item) => (getConnectedKind(item) === "linked" ? "已对接" : "未对接");
  const getConnectActionLabel = (item) => (getConnectedKind(item) === "linked" ? "查看" : "对接");

  const normalizeProductLink = (url) => {
    const text = asText(url).trim();
    if (!text) {
      return "";
    }
    try {
      const parsed = new URL(text, location.origin);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
    } catch (_) {
      return "";
    }
  };

  const getConnectedLink = (item) => normalizeProductLink(item.child?.link);

  const getDetailLink = (item) => normalizeProductLink(item?.link);

  const includesText = (source, query) => {
    if (!query) {
      return true;
    }
    return normalizeSearchText(source).includes(normalizeSearchText(query));
  };

  const root = document.createElement("section");
  const iconUrl = chrome.runtime.getURL("assets/icon-48.png");
  root.id = ROOT_ID;
  root.innerHTML = `
    <button class="ldxp-mini-launcher" data-action="expand" title="展开货源增强筛选">
      <img class="ldxp-mini-icon" src="${iconUrl}" alt="">
    </button>
    <div class="ldxp-panel">
      <div class="ldxp-titlebar">
        <div>
          <div class="ldxp-title">
            <span class="ldxp-title-mark">筛</span>
            <span>货源增强筛选</span>
            <span class="ldxp-title-badge">v${escapeHtml(EXTENSION_VERSION)}</span>
          </div>
          <div class="ldxp-subtitle">拉取接口数据后在本页筛选，不修改原站数据</div>
        </div>
        <div class="ldxp-title-actions">
          <button class="ldxp-icon-btn" data-action="collapse" title="最小化">-</button>
          <button class="ldxp-icon-btn" data-action="close" title="关闭">x</button>
        </div>
      </div>

      <div class="ldxp-body">
        <div class="ldxp-controls">
          <label>
            <span>商品关键词</span>
            <input data-field="keyword" type="search" placeholder="商品名称关键词">
          </label>
          <label>
            <span>商品类型</span>
            <select data-field="goodsType">
              <option value="">全部</option>
              <option value="card">卡密</option>
              <option value="article">知识</option>
              <option value="resource">资源</option>
              <option value="equity">权益</option>
            </select>
          </label>
          <label>
            <span>最多拉取页数</span>
            <input data-field="pages" type="number" min="1" max="${MAX_FETCH_PAGES}" value="5">
          </label>
          <label>
            <span>成本价最低</span>
            <input data-field="minCost" type="number" min="0" step="0.01" placeholder="不限">
          </label>
          <label>
            <span>成本价最高</span>
            <input data-field="maxCost" type="number" min="0" step="0.01" placeholder="不限">
          </label>
          <label>
            <span>库存</span>
            <select data-field="stockMode">
              <option value="all">全部</option>
              <option value="in">仅有库存</option>
              <option value="out">仅无库存</option>
            </select>
          </label>
          <label>
            <span>状态</span>
            <select data-field="statusMode">
              <option value="all">全部</option>
              <option value="normal">正常</option>
              <option value="off">未上架</option>
            </select>
          </label>
          <label>
            <span>关联状态</span>
            <select data-field="connected">
              <option value="all">全部</option>
              <option value="linked">已对接</option>
              <option value="unlinked">未对接</option>
            </select>
          </label>
          <label>
            <span>分类关键词</span>
            <input data-field="categoryKeyword" type="search" placeholder="分类包含">
          </label>
          <label>
            <span>商家名称</span>
            <input data-field="merchantKeyword" type="search" placeholder="商家包含">
          </label>
          <label>
            <span>排序</span>
            <select data-field="sort">
              <option value="default">默认</option>
              <option value="costAsc">成本价升序</option>
              <option value="costDesc">成本价降序</option>
              <option value="stockAsc">库存升序</option>
              <option value="stockDesc">库存降序</option>
              <option value="salesDesc">销量降序</option>
            </select>
          </label>
          <label>
            <span>每页显示</span>
            <select data-field="pageSize">
              <option value="5">5</option>
              <option value="10" selected>10</option>
              <option value="15">15</option>
              <option value="20">20</option>
              <option value="25">25</option>
              <option value="30">30</option>
            </select>
          </label>
        </div>

        <div class="ldxp-actions">
          <button class="ldxp-primary" data-action="fetch">开始拉取</button>
          <button data-action="apply">筛选当前数据</button>
          <button data-action="reset">重置</button>
          <span class="ldxp-status" data-role="status">等待操作</span>
        </div>

        <div class="ldxp-resultbar">
          <span data-role="summary">暂无数据</span>
          <div class="ldxp-pager">
            <button data-action="first">首页</button>
            <button data-action="prev">上一页</button>
            <input data-field="pageJump" type="number" min="1" value="1" title="页码">
            <button data-action="jump">跳转</button>
            <span data-role="pageInfo">/ 1</span>
            <button data-action="next">下一页</button>
            <button data-action="last">末页</button>
          </div>
        </div>

        <div class="ldxp-table-wrap">
          <table>
            <thead>
              <tr>
                <th class="ldxp-col-image">图片</th>
                <th>商品</th>
                <th>店铺</th>
                <th>分类</th>
                <th>售价</th>
                <th>成本价</th>
                <th>库存</th>
                <th>销量</th>
                <th>状态</th>
                <th>关联</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody data-role="rows">
              <tr><td colspan="11" class="ldxp-empty">暂无结果</td></tr>
            </tbody>
          </table>
        </div>

      </div>
      <div class="ldxp-author-note">
        <span>角落小纸条：觉得好用的话，下次来哇咔咔这里补一单小小感谢；挑最便宜的也完全 OK，主要是让哇咔咔开心一下。</span>
        <a href="https://pay.ldxp.cn/shop/V2YZIFWM" target="_blank" rel="noopener noreferrer">作者卡网</a>
      </div>
      <div class="ldxp-resize-handle" title="拖动调整面板大小"></div>
    </div>
    <div class="ldxp-connect-modal" data-role="connectModal" hidden></div>
    <div class="ldxp-detail-modal" data-role="detailModal" hidden></div>
  `;
  document.body.appendChild(root);

  const $ = (selector) => root.querySelector(selector);
  const panelEl = $(".ldxp-panel");
  const bodyEl = $(".ldxp-body");
  const titlebarEl = $(".ldxp-titlebar");
  const resizeHandleEl = $(".ldxp-resize-handle");
  const rowsEl = $('[data-role="rows"]');
  const statusEl = $('[data-role="status"]');
  const summaryEl = $('[data-role="summary"]');
  const pageInfoEl = $('[data-role="pageInfo"]');
  const fetchButton = $('[data-action="fetch"]');
  const connectModalEl = $('[data-role="connectModal"]');
  const detailModalEl = $('[data-role="detailModal"]');

  const field = (name) => $(`[data-field="${name}"]`);

  const setStatus = (text, tone = "") => {
    statusEl.textContent = text;
    statusEl.dataset.tone = tone;
  };

  const readFilters = () => ({
    keyword: field("keyword").value.trim(),
    goodsType: field("goodsType").value,
    pages: Math.min(Math.max(asNumber(field("pages").value, 1), 1), MAX_FETCH_PAGES),
    minCost: asNumber(field("minCost").value, NaN),
    maxCost: asNumber(field("maxCost").value, NaN),
    stockMode: field("stockMode").value,
    statusMode: field("statusMode").value,
    connected: field("connected").value,
    categoryKeyword: field("categoryKeyword").value.trim(),
    merchantKeyword: field("merchantKeyword").value.trim(),
    sort: field("sort").value,
    pageSize: asNumber(field("pageSize").value, 10)
  });

  const normalizePage = (payload) => {
    const list = Array.isArray(payload?.data?.list) ? payload.data.list : [];
    const total = asNumber(payload?.data?.total, null);
    return {
      list,
      total: Number.isFinite(total) && total >= 0 ? total : null
    };
  };

  const buildRequestBody = (page, pageSize, filters) => ({
    current: page,
    pageSize,
    name: "",
    goods_type: filters.goodsType,
    keywords: filters.keyword
  });

  const describeHtmlResponse = (raw, url, edgeError) => {
    const lower = raw.toLocaleLowerCase();
    if (/http_ratelimit/i.test(edgeError) || lower.includes("acw_sc__v2")) {
      return {
        kind: "阿里云 ESA 限流验证页",
        retryable: false,
        authenticationPage: false,
        rateLimited: true
      };
    }
    if (lower.includes("err_blocked_by_client") || lower.includes("blocked by client")) {
      return { kind: "浏览器拦截页", retryable: false, authenticationPage: false, rateLimited: false };
    }
    if (/captcha|challenge|waf|安全验证|安全校验|人机验证|verify you are human/i.test(lower)) {
      return { kind: "站点安全校验页", retryable: false, authenticationPage: false, rateLimited: false };
    }
    if (/login|signin|登录|重新登录/i.test(lower) || /\/login(?:[/?#]|$)/i.test(url)) {
      return { kind: "登录页", retryable: false, authenticationPage: true, rateLimited: false };
    }
    const title = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
      ?.replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return {
      kind: title ? `网页（${title.slice(0, 80)}）` : "HTML 页面",
      retryable: true,
      authenticationPage: false,
      rateLimited: false
    };
  };

  const parseMerchantApiResponse = async (response) => {
    const contentType = response.headers.get("content-type")?.toLocaleLowerCase() || "";
    const edgeError = response.headers.get("x-tengine-error") || "";
    const raw = (await response.text()).replace(/^\uFEFF/, "").trim();
    const looksLikeHtml = contentType.includes("text/html") || /^</.test(raw);
    const responseInfo = `HTTP ${response.status}${contentType ? `，${contentType}` : ""}`;

    if (looksLikeHtml) {
      const redirectedToLogin = response.redirected && /login|signin|登录/i.test(response.url);
      const htmlResponse = describeHtmlResponse(raw, response.url, edgeError);
      const error = new Error(
        redirectedToLogin || htmlResponse.authenticationPage
          ? "登录状态可能已失效，接口跳转到了登录页。请刷新原站并重新登录后重试。"
          : htmlResponse.rateLimited
            ? "原站的阿里云 ESA 拒绝了本次请求（denied by http_ratelimit）。这是站点限流，不是登录或 JSON 解析问题。"
          : htmlResponse.retryable
            ? `原站暂时返回了${htmlResponse.kind}而不是 JSON（${responseInfo}），通常是连续请求触发了限流。`
            : `接口返回了${htmlResponse.kind}而不是 JSON（${responseInfo}），请处理页面拦截后重试。`
      );
      error.isHtmlResponse = true;
      error.isTransientHtmlResponse = htmlResponse.retryable && !redirectedToLogin;
      error.isAuthenticationPage = htmlResponse.authenticationPage || redirectedToLogin;
      error.isRateLimitResponse = htmlResponse.rateLimited;
      throw error;
    }

    if (!raw) {
      throw new Error(`接口返回为空（HTTP ${response.status}），请稍后重试。`);
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (_) {
      throw new Error(`接口返回的不是有效 JSON（HTTP ${response.status}），请稍后重试。`);
    }

    if (!response.ok) {
      throw new Error(payload?.msg || payload?.message || `接口请求失败：HTTP ${response.status}`);
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("接口返回格式异常，请稍后重试。");
    }

    return payload;
  };

  const postMerchantApi = async (url, body, signal, options = {}) => {
    const token = getToken();
    const { allowCookieFallback = true } = options;
    const requestUrl = new URL(url, location.origin).href;
    const request = (includeToken) => {
      const headers = {
        "Content-Type": "application/json;charset=UTF-8",
        "Accept": "application/json, text/plain, */*",
        "X-Requested-With": "XMLHttpRequest"
      };
      if (includeToken && token) {
        headers["Merchant-Token"] = token;
      }
      return fetch(requestUrl, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify(body),
        signal
      });
    };

    let response = await request(true);
    let payload;
    try {
      payload = await parseMerchantApiResponse(response);
    } catch (error) {
      if (!error.isHtmlResponse || error.isRateLimitResponse || !token || !allowCookieFallback) {
        throw error;
      }
      response = await request(false);
      payload = await parseMerchantApiResponse(response);
    }

    if (payload.code !== 1) {
      throw new Error(payload.msg || payload.message || `接口返回异常：${payload.code}`);
    }

    return payload;
  };

  const fetchPage = async (page, pageSize, filters, signal) => {
    const payload = await postMerchantApi(API_URL, buildRequestBody(page, pageSize, filters), signal, {
      allowCookieFallback: page === 1
    });
    return normalizePage(payload);
  };

  const waitForFetchDelay = (milliseconds, signal) =>
    new Promise((resolve, reject) => {
      let timer;
      const abort = () => {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        reject(error);
      };

      if (signal?.aborted) {
        abort();
        return;
      }

      timer = window.setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, milliseconds);
      signal?.addEventListener("abort", abort, { once: true });
    });

  const fetchPageWithRetry = async (page, pageSize, filters, signal) => {
    let lastError;

    for (let attempt = 0; attempt <= FETCH_PAGE_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await fetchPage(page, pageSize, filters, signal);
      } catch (error) {
        lastError = error;
        const canRetry = error.isTransientHtmlResponse && attempt < FETCH_PAGE_RETRY_DELAYS_MS.length;
        if (!canRetry || error.name === "AbortError") {
          break;
        }

        const delay = FETCH_PAGE_RETRY_DELAYS_MS[attempt];
        setStatus(
          `第 ${page} 批返回临时网页，${Math.ceil(delay / 1000)} 秒后重试（${attempt + 1}/${FETCH_PAGE_RETRY_DELAYS_MS.length}）`,
          "busy"
        );
        await waitForFetchDelay(delay, signal);
      }
    }

    if (lastError?.name === "AbortError") {
      throw lastError;
    }

    const pageError = new Error(`第 ${page} 批请求失败：${lastError?.message || "未知错误"}`);
    pageError.isHtmlResponse = Boolean(lastError?.isHtmlResponse);
    pageError.isRateLimitResponse = Boolean(lastError?.isRateLimitResponse);
    throw pageError;
  };

  const applyFilters = () => {
    const filters = readFilters();
    state.pageSize = filters.pageSize;
    let data = state.raw.slice();

    if (filters.keyword) {
      data = data.filter((item) => includesText(getItemSearchText(item), filters.keyword));
    }

    if (Number.isFinite(filters.minCost)) {
      data = data.filter((item) => {
        const cost = getCostPrice(item);
        return cost !== null && cost >= filters.minCost;
      });
    }

    if (Number.isFinite(filters.maxCost)) {
      data = data.filter((item) => {
        const cost = getCostPrice(item);
        return cost !== null && cost <= filters.maxCost;
      });
    }

    if (filters.stockMode === "in") {
      data = data.filter((item) => {
        const stock = getStock(item);
        return stock === null || stock > 0;
      });
    } else if (filters.stockMode === "out") {
      data = data.filter((item) => {
        const stock = getStock(item);
        return stock === null || stock <= 0;
      });
    }

    if (filters.statusMode !== "all") {
      data = data.filter((item) => {
        const kind = getStatusKind(item);
        return kind === "unknown" || kind === filters.statusMode;
      });
    }

    if (filters.connected !== "all") {
      data = data.filter((item) => {
        const kind = getConnectedKind(item);
        return kind === "unknown" || kind === filters.connected;
      });
    }

    if (filters.categoryKeyword) {
      data = data.filter((item) => includesText(getCategorySearchText(item), filters.categoryKeyword));
    }

    if (filters.merchantKeyword) {
      data = data.filter((item) => includesText(getMerchantSearchText(item), filters.merchantKeyword));
    }

    const sorters = {
      costAsc: (a, b) => (getCostPrice(a) ?? Number.POSITIVE_INFINITY) - (getCostPrice(b) ?? Number.POSITIVE_INFINITY),
      costDesc: (a, b) => (getCostPrice(b) ?? Number.NEGATIVE_INFINITY) - (getCostPrice(a) ?? Number.NEGATIVE_INFINITY),
      stockAsc: (a, b) => (getStock(a) ?? Number.POSITIVE_INFINITY) - (getStock(b) ?? Number.POSITIVE_INFINITY),
      stockDesc: (a, b) => (getStock(b) ?? Number.NEGATIVE_INFINITY) - (getStock(a) ?? Number.NEGATIVE_INFINITY),
      salesDesc: (a, b) => (getSales(b) ?? Number.NEGATIVE_INFINITY) - (getSales(a) ?? Number.NEGATIVE_INFINITY)
    };
    if (sorters[filters.sort]) {
      data.sort(sorters[filters.sort]);
    }

    state.filtered = data;
    state.lastSummary = state.raw.length ? `已拉取 ${state.raw.length} 条，筛选后 ${state.filtered.length} 条` : "暂无数据";
    state.currentPage = 1;
    render();
  };

  const render = () => {
    const total = state.filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / state.pageSize));
    if (state.currentPage > totalPages) {
      state.currentPage = totalPages;
    }

    const start = (state.currentPage - 1) * state.pageSize;
    const pageItems = state.filtered.slice(start, start + state.pageSize);

    summaryEl.textContent = state.lastSummary || `已拉取 ${state.raw.length} 条，筛选后 ${total} 条`;
    field("pageJump").max = String(totalPages);
    field("pageJump").value = String(state.currentPage);
    pageInfoEl.textContent = `/ ${totalPages}`;

    if (!pageItems.length) {
      rowsEl.innerHTML = `<tr><td colspan="11" class="ldxp-empty">暂无结果</td></tr>`;
      return;
    }

    rowsEl.innerHTML = pageItems
      .map((item) => {
        const image = getImage(item);
        const title = getProductTitle(item) || "-";
        const id = getProductId(item);
        const stock = getStock(item);
        const stockText = stock === null ? "未知" : String(stock);
        const salePrice = money(getSalePrice(item));
        const costPrice = money(getCostPrice(item));
        const statusLabel = getStatusLabel(item);
        const statusKind = getStatusKind(item);
        const connectedLabel = getConnectedLabel(item);
        const connectedKind = getConnectedKind(item);
        const connectActionLabel = getConnectActionLabel(item);
        const connectedLink = getConnectedLink(item);
        const detailLink = getDetailLink(item);
        const sales = getSales(item);
        return `
          <tr>
            <td class="ldxp-col-image">
              ${
                image
                  ? `<img src="${escapeHtml(image)}" alt="">`
                  : `<span class="ldxp-no-image">无图</span>`
              }
            </td>
            <td>
              <div class="ldxp-name" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
              <div class="ldxp-meta">${id ? `ID: ${escapeHtml(id)}` : ""}</div>
            </td>
            <td>${escapeHtml(getMerchant(item) || "-")}</td>
            <td>${escapeHtml(getCategory(item) || "-")}</td>
            <td class="ldxp-money">${salePrice === "-" ? "-" : `¥${salePrice}`}</td>
            <td class="ldxp-money ldxp-strong">${costPrice === "-" ? "-" : `¥${costPrice}`}</td>
            <td><span class="ldxp-number ${stock === null ? "is-unknown" : stock > 0 ? "is-ok" : "is-empty"}">${stockText}</span></td>
            <td><span class="ldxp-number ${sales === null ? "is-unknown" : ""}">${sales === null ? "-" : sales}</span></td>
            <td><span class="ldxp-badge ldxp-status-${escapeHtml(statusKind)}">${escapeHtml(statusLabel)}</span></td>
            <td>
              ${
                connectedKind === "linked" && connectedLink
                  ? `<a class="ldxp-connect-action ldxp-connect-${escapeHtml(connectedKind)}" href="${escapeHtml(connectedLink)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(`${connectedLabel}，打开已对接商品`)}">${escapeHtml(connectActionLabel)}</a>`
                  : connectedKind === "unlinked"
                    ? `<button class="ldxp-connect-action ldxp-connect-${escapeHtml(connectedKind)}" data-action="connect" data-id="${escapeHtml(id)}" title="打开对接配置">${escapeHtml(connectActionLabel)}</button>`
                    : `<span class="ldxp-badge ldxp-connect-${escapeHtml(connectedKind)}">${escapeHtml(connectedLabel)}</span>`
              }
            </td>
            <td>
              ${
                detailLink
                  ? `<button class="ldxp-connect-action" data-action="viewDetail" data-id="${escapeHtml(id)}" title="弹窗查看商品详情">详情</button>`
                  : `<span class="ldxp-badge">-</span>`
              }
            </td>
          </tr>
        `;
      })
      .join("");
  };

  const startFetch = async () => {
    if (state.loading) {
      state.abortController?.abort();
      return;
    }

    const filters = readFilters();
    state.loading = true;
    state.abortController = new AbortController();
    state.raw = [];
    state.filtered = [];
    state.lastSummary = "";
    fetchButton.textContent = "停止拉取";
    setStatus("正在请求第 1 页...", "busy");
    render();

    try {
      let serverTotal = null;
      const itemLimit = filters.pages * LOGICAL_FETCH_PAGE_SIZE;
      let apiPageSize = Math.min(itemLimit, MAX_API_FETCH_SIZE);
      let apiRequestLimit = Math.ceil(itemLimit / apiPageSize);

      for (let requestPage = 1; requestPage <= apiRequestLimit; requestPage += 1) {
        if (requestPage > 1) {
          await waitForFetchDelay(FETCH_PAGE_INTERVAL_MS, state.abortController.signal);
        }
        setStatus(`正在请求第 ${requestPage} / ${apiRequestLimit} 批...`, "busy");
        const { list, total } = await fetchPageWithRetry(
          requestPage,
          apiPageSize,
          filters,
          state.abortController.signal
        );
        if (total !== null) {
          serverTotal = total;
        }

        if (
          requestPage === 1 &&
          list.length > 0 &&
          list.length < apiPageSize &&
          serverTotal !== null &&
          serverTotal > list.length
        ) {
          apiPageSize = list.length;
          apiRequestLimit = Math.ceil(itemLimit / apiPageSize);
        }

        const remaining = itemLimit - state.raw.length;
        state.raw.push(...list.slice(0, remaining));
        state.lastSummary = `已拉取 ${state.raw.length} 条，筛选后 ${state.filtered.length} 条`;

        if (
          state.raw.length >= itemLimit ||
          (serverTotal !== null && state.raw.length >= serverTotal) ||
          list.length === 0 ||
          (serverTotal === null && list.length < apiPageSize)
        ) {
          break;
        }
      }

      applyFilters();
      state.lastSummary = `已拉取 ${state.raw.length} 条，筛选后 ${state.filtered.length} 条`;
      setStatus("拉取完成", "ok");
    } catch (error) {
      if (error.name === "AbortError") {
        setStatus("已停止拉取", "warn");
      } else {
        const partialDataNote = state.raw.length
          ? `（已保留 ${state.raw.length} 条已成功拉取的数据）`
          : "";
        setStatus(`${error.message || "拉取失败"}${partialDataNote}`, "error");
      }
      applyFilters();
    } finally {
      state.loading = false;
      state.abortController = null;
      fetchButton.textContent = "开始拉取";
    }
  };

  const reset = () => {
    field("keyword").value = "";
    field("goodsType").value = "";
    field("pages").value = "5";
    field("minCost").value = "";
    field("maxCost").value = "";
    field("stockMode").value = "all";
    field("statusMode").value = "all";
    field("connected").value = "all";
    field("categoryKeyword").value = "";
    field("merchantKeyword").value = "";
    field("sort").value = "default";
    field("pageSize").value = "10";
    state.raw = [];
    state.filtered = [];
    state.currentPage = 1;
    state.lastSummary = "暂无数据";
    setStatus("已重置");
    render();
  };

  const getDefaultConnectForm = (item) => {
    const cost = getCostPrice(item) ?? 0;
    const minPrice = getMinimumSalePrice(item);
    const addRate = minPrice !== null && cost > 0
      ? Math.max(0, ((minPrice - cost) / cost) * 100)
      : 10;

    return normalizeConnectForm({
      name: getProductTitle(item),
      name_sync: 1,
      description: item.description || "",
      description_sync: 1,
      category_id: 0,
      add_type: 1,
      add_rate: Number(addRate.toFixed(2)),
      add_price: 0,
      price: 0
    }, item);
  };

  const getMinimumSalePrice = (item) => {
    const minPrice = asNumber(item.agent_price_limit, null);
    return minPrice !== null && minPrice > 0 ? minPrice : null;
  };

  const roundPrice = (value) => {
    const num = asNumber(value, 0);
    return Number((Math.ceil(Math.max(0, num) * 100) / 100).toFixed(2));
  };

  const calculateConnectPrice = (form, item) => {
    const cost = getCostPrice(item) ?? 0;
    const minPrice = getMinimumSalePrice(item);
    let calculated = cost;

    if (form.add_type === 1) {
      calculated = cost * (1 + Math.max(0, asNumber(form.add_rate, 0)) / 100);
    } else if (form.add_type === 2) {
      calculated = cost + Math.max(0, asNumber(form.add_price, 0));
    }

    const rawPrice = roundPrice(calculated);
    const raised = minPrice !== null && rawPrice < minPrice;
    return {
      price: raised ? roundPrice(minPrice) : rawPrice,
      rawPrice,
      minPrice,
      raised
    };
  };

  const normalizeConnectForm = (form, item) => {
    const next = {
      ...form,
      add_type: asNumber(form.add_type, 1),
      add_rate: Math.max(0, asNumber(form.add_rate, 0)),
      add_price: Math.max(0, asNumber(form.add_price, 0))
    };
    next.price = calculateConnectPrice(next, item).price;
    return next;
  };

  const findItemById = (id) =>
    state.raw.find((item) => String(getProductId(item)) === String(id)) ||
    state.filtered.find((item) => String(getProductId(item)) === String(id));

  const openConnectModal = async (item) => {
    if (!item) {
      setStatus("没有找到要对接的商品", "error");
      return;
    }

    state.connect.visible = true;
    state.connect.item = item;
    state.connect.categories = [];
    state.connect.loading = true;
    state.connect.submitting = false;
    state.connect.error = "";
    state.connect.form = getDefaultConnectForm(item);
    renderConnectModal();

    try {
      const payload = await postMerchantApi("/merchantApi/MyParent/goodsCategory", {
        goods_type: item.goods_type || ""
      });
      state.connect.categories = Array.isArray(payload.data) ? payload.data : [];
      state.connect.error = "";
    } catch (error) {
      state.connect.error = error.message || "分类读取失败";
    } finally {
      state.connect.loading = false;
      renderConnectModal();
    }
  };

  const closeConnectModal = () => {
    state.connect.visible = false;
    state.connect.item = null;
    state.connect.categories = [];
    state.connect.loading = false;
    state.connect.submitting = false;
    state.connect.error = "";
    state.connect.form = null;
    renderConnectModal();
  };

  const readConnectForm = () => {
    const read = (name) => connectModalEl.querySelector(`[data-connect-field="${name}"]`);
    const current = state.connect.form || {};
    const form = {
      name: read("name")?.value.trim() || "",
      name_sync: read("name_sync")?.checked ? 1 : 0,
      description: current.description || "",
      description_sync: read("description_sync")?.checked ? 1 : 0,
      category_id: asNumber(read("category_id")?.value, current.category_id ?? 0),
      add_type: asNumber(read("add_type")?.value, current.add_type ?? 1),
      add_rate: asNumber(read("add_rate")?.value, current.add_rate ?? 0),
      add_price: asNumber(read("add_price")?.value, current.add_price ?? 0),
      price: asNumber(read("price")?.value, current.price ?? 0)
    };
    return state.connect.item ? normalizeConnectForm(form, state.connect.item) : form;
  };

  const renderMinimumPriceTip = (result) => {
    if (result.minPrice === null) {
      return "";
    }

    const text = result.raised
      ? `商家要求最低售价 ¥${money(result.minPrice)}，已自动提升到最低价。`
      : `商家要求最低售价 ¥${money(result.minPrice)}，当前销售价已满足。`;
    return `<div class="ldxp-connect-min-tip" data-role="connectMinTip" data-raised="${result.raised ? "1" : "0"}">${escapeHtml(text)}</div>`;
  };

  const refreshConnectPriceFields = () => {
    if (!state.connect.visible || !state.connect.item || !state.connect.form) {
      return;
    }

    state.connect.form = readConnectForm();
    const result = calculateConnectPrice(state.connect.form, state.connect.item);
    const priceInput = connectModalEl.querySelector('[data-connect-field="price"]');
    const minTip = connectModalEl.querySelector('[data-role="connectMinTip"]');
    if (priceInput) {
      priceInput.value = String(result.price);
    }
    if (minTip) {
      minTip.textContent = result.raised
        ? `商家要求最低售价 ¥${money(result.minPrice)}，已自动提升到最低价。`
        : `商家要求最低售价 ¥${money(result.minPrice)}，当前销售价已满足。`;
      minTip.dataset.raised = result.raised ? "1" : "0";
    }
  };

  const submitConnect = async () => {
    if (!state.connect.item || state.connect.submitting) {
      return;
    }

    state.connect.form = readConnectForm();
    state.connect.submitting = true;
    state.connect.error = "";
    renderConnectModal();

    try {
      const payload = await postMerchantApi("/merchantApi/MyParent/connectGoods", {
        ...state.connect.form,
        goods_id: getProductId(state.connect.item),
        name_sync: state.connect.form.name_sync ? 1 : 0,
        description_sync: state.connect.form.description_sync ? 1 : 0
      });

      if (payload.data && typeof payload.data === "object") {
        state.connect.item.child = payload.data;
      } else {
        state.connect.item.child = state.connect.item.child || { link: "" };
      }

      setStatus("对接成功，建议重新拉取刷新状态", "ok");
      closeConnectModal();
      render();
    } catch (error) {
      state.connect.error = error.message || "对接失败";
      state.connect.submitting = false;
      renderConnectModal();
    }
  };

  function renderConnectModal() {
    if (!state.connect.visible || !state.connect.item || !state.connect.form) {
      connectModalEl.hidden = true;
      connectModalEl.innerHTML = "";
      return;
    }

    const item = state.connect.item;
    const form = state.connect.form;
    const categories = state.connect.categories;
    const cost = getCostPrice(item);
    const title = getProductTitle(item) || "-";
    const disabled = state.connect.loading || state.connect.submitting ? "disabled" : "";
    const priceResult = calculateConnectPrice(form, item);
    const addInput = form.add_type === 1
      ? `
          <label>
            <span>加价比例 %</span>
            <input data-connect-field="add_rate" type="number" min="0" step="0.01" value="${escapeHtml(form.add_rate)}" ${disabled}>
          </label>
        `
      : form.add_type === 2
        ? `
          <label>
            <span>加价金额</span>
            <input data-connect-field="add_price" type="number" min="0" step="0.01" value="${escapeHtml(form.add_price)}" ${disabled}>
          </label>
        `
        : "";
    connectModalEl.hidden = false;
    connectModalEl.innerHTML = `
      <div class="ldxp-connect-backdrop" data-action="connectClose"></div>
      <div class="ldxp-connect-card" role="dialog" aria-modal="true" aria-label="商品对接配置">
        <div class="ldxp-connect-head">
          <div>
            <div class="ldxp-connect-title">对接商品</div>
            <div class="ldxp-connect-subtitle" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
          </div>
          <button class="ldxp-icon-btn" data-action="connectClose" title="关闭">x</button>
        </div>
        <div class="ldxp-connect-body">
          <label>
            <span>商品名称</span>
            <input data-connect-field="name" value="${escapeHtml(form.name)}" ${disabled}>
          </label>
          <label>
            <span>店内分类</span>
            <select data-connect-field="category_id" ${disabled}>
              <option value="0">默认 / 稍后再选</option>
              ${categories.map((category) => `<option value="${escapeHtml(category.id)}" ${String(category.id) === String(form.category_id) ? "selected" : ""}>${escapeHtml(category.name || category.title || category.id)}</option>`).join("")}
            </select>
          </label>
          <label>
            <span>加价方式</span>
            <select data-connect-field="add_type" ${disabled}>
              <option value="1" ${form.add_type === 1 ? "selected" : ""}>百分比加价</option>
              <option value="2" ${form.add_type === 2 ? "selected" : ""}>固定金额加价</option>
              <option value="3" ${form.add_type === 3 ? "selected" : ""}>与货源价一致</option>
            </select>
          </label>
          ${addInput}
          <label>
            <span>销售价</span>
            <input data-connect-field="price" type="number" min="0" step="0.01" value="${escapeHtml(priceResult.price)}" readonly ${disabled}>
          </label>
          <label class="ldxp-connect-check">
            <input data-connect-field="name_sync" type="checkbox" ${form.name_sync ? "checked" : ""} ${disabled}>
            <span>自动同步货源标题</span>
          </label>
          <label class="ldxp-connect-check">
            <input data-connect-field="description_sync" type="checkbox" ${form.description_sync ? "checked" : ""} ${disabled}>
            <span>自动同步货源描述</span>
          </label>
          <div class="ldxp-connect-tip">货源成本价：${cost === null ? "未知" : `¥${money(cost)}`}。点击确定会调用原站对接接口。</div>
          ${renderMinimumPriceTip(priceResult)}
          ${state.connect.error ? `<div class="ldxp-connect-error">${escapeHtml(state.connect.error)}</div>` : ""}
        </div>
        <div class="ldxp-connect-foot">
          <button data-action="connectClose" ${state.connect.submitting ? "disabled" : ""}>取消</button>
          <button class="ldxp-primary" data-action="connectSubmit" ${disabled}>${state.connect.submitting ? "正在对接..." : state.connect.loading ? "读取分类..." : "确定对接"}</button>
        </div>
      </div>
    `;
  }

  const openDetailModal = (item) => {
    if (!item) {
      setStatus("没有找到要查看的商品", "error");
      return;
    }
    const link = getDetailLink(item);
    if (!link) {
      setStatus("该商品没有可打开的详情链接", "error");
      return;
    }
    state.detail.visible = true;
    state.detail.item = item;
    renderDetailModal();
  };

  const closeDetailModal = () => {
    state.detail.visible = false;
    state.detail.item = null;
    renderDetailModal();
  };

  function renderDetailModal() {
    if (!state.detail.visible || !state.detail.item) {
      detailModalEl.hidden = true;
      detailModalEl.innerHTML = "";
      return;
    }
    const item = state.detail.item;
    const link = getDetailLink(item);
    const title = getProductTitle(item) || "-";
    detailModalEl.hidden = false;
    detailModalEl.innerHTML = `
      <div class="ldxp-detail-backdrop" data-action="detailClose"></div>
      <div class="ldxp-detail-card" role="dialog" aria-modal="true" aria-label="商品详情">
        <div class="ldxp-detail-head">
          <div>
            <div class="ldxp-detail-title">商品详情</div>
            <div class="ldxp-detail-subtitle" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
          </div>
          <div class="ldxp-detail-actions">
            <a class="ldxp-detail-open" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" title="在新标签页打开">新窗口</a>
            <button class="ldxp-icon-btn" data-action="detailClose" title="关闭">x</button>
          </div>
        </div>
        <div class="ldxp-detail-body">
          <iframe class="ldxp-detail-iframe" src="${escapeHtml(link)}" referrerpolicy="no-referrer-when-downgrade"></iframe>
        </div>
      </div>
    `;
  }

  connectModalEl.addEventListener("input", (event) => {
    const target = event.target instanceof HTMLElement ? event.target.closest("[data-connect-field]") : null;
    if (!target || !["add_rate", "add_price"].includes(target.dataset.connectField || "")) {
      return;
    }
    refreshConnectPriceFields();
  });

  connectModalEl.addEventListener("change", (event) => {
    const target = event.target instanceof HTMLElement ? event.target.closest("[data-connect-field]") : null;
    if (!target) {
      return;
    }

    state.connect.form = readConnectForm();
    if (target.dataset.connectField === "add_type") {
      renderConnectModal();
      return;
    }

    if (["add_rate", "add_price"].includes(target.dataset.connectField || "")) {
      refreshConnectPriceFields();
    }
  });

  root.addEventListener("click", (event) => {
    if (root.dataset.miniDragging === "1") {
      root.dataset.miniDragging = "";
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    const actionTarget = event.target instanceof HTMLElement ? event.target.closest("[data-action]") : null;
    const action = actionTarget instanceof HTMLElement ? actionTarget.dataset.action : "";
    if (!action) {
      return;
    }

    if (action === "fetch") {
      startFetch();
    } else if (action === "apply") {
      state.lastSummary = `已拉取 ${state.raw.length} 条，筛选后 ${state.filtered.length} 条`;
      applyFilters();
      setStatus("已筛选当前数据", "ok");
    } else if (action === "reset") {
      reset();
    } else if (action === "first") {
      state.currentPage = 1;
      render();
    } else if (action === "prev") {
      state.currentPage = Math.max(1, state.currentPage - 1);
      render();
    } else if (action === "jump") {
      const totalPages = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
      state.currentPage = Math.min(Math.max(asNumber(field("pageJump").value, 1), 1), totalPages);
      render();
    } else if (action === "next") {
      const totalPages = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
      state.currentPage = Math.min(totalPages, state.currentPage + 1);
      render();
    } else if (action === "last") {
      state.currentPage = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
      render();
    } else if (action === "collapse") {
      minimizePanel();
    } else if (action === "expand") {
      expandPanel();
    } else if (action === "close") {
      root.remove();
    } else if (action === "connect") {
      openConnectModal(findItemById(actionTarget.dataset.id));
    } else if (action === "connectClose") {
      closeConnectModal();
    } else if (action === "connectSubmit") {
      submitConnect();
    } else if (action === "viewDetail") {
      openDetailModal(findItemById(actionTarget.dataset.id));
    } else if (action === "detailClose") {
      closeDetailModal();
    }
  });

  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      if (event.target === field("pageJump")) {
        const totalPages = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
        state.currentPage = Math.min(Math.max(asNumber(field("pageJump").value, 1), 1), totalPages);
        render();
        return;
      }
      applyFilters();
    }
  });

  let dragState = null;
  titlebarEl.addEventListener("mousedown", (event) => {
    if (event.target instanceof HTMLElement && event.target.closest("button")) {
      return;
    }
    const rect = root.getBoundingClientRect();
    dragState = {
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top
    };
    document.addEventListener("mousemove", onDragMove);
    document.addEventListener("mouseup", onDragEnd);
    event.preventDefault();
  });

  function onDragMove(event) {
    if (!dragState) {
      return;
    }
    const nextLeft = Math.max(8, Math.min(window.innerWidth - 120, dragState.left + event.clientX - dragState.startX));
    const nextTop = Math.max(8, Math.min(window.innerHeight - 60, dragState.top + event.clientY - dragState.startY));
    root.style.left = `${nextLeft}px`;
    root.style.top = `${nextTop}px`;
    root.style.right = "auto";
  }

  function onDragEnd() {
    dragState = null;
    document.removeEventListener("mousemove", onDragMove);
    document.removeEventListener("mouseup", onDragEnd);
  }

  let miniDragState = null;
  const miniLauncherEl = $(".ldxp-mini-launcher");
  miniLauncherEl.addEventListener("mousedown", (event) => {
    const rect = root.getBoundingClientRect();
    miniDragState = {
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      moved: false
    };
    root.dataset.miniDragging = "";
    document.addEventListener("mousemove", onMiniDragMove);
    document.addEventListener("mouseup", onMiniDragEnd);
    event.preventDefault();
  });

  function onMiniDragMove(event) {
    if (!miniDragState) {
      return;
    }

    const dx = event.clientX - miniDragState.startX;
    const dy = event.clientY - miniDragState.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      miniDragState.moved = true;
    }

    const miniWidth = MINI_WIDTH;
    const miniHeight = MINI_HEIGHT;
    const nextLeft = Math.max(VIEWPORT_GAP, Math.min(window.innerWidth - miniWidth - VIEWPORT_GAP, miniDragState.left + dx));
    const nextTop = Math.max(VIEWPORT_GAP, Math.min(window.innerHeight - miniHeight - VIEWPORT_GAP, miniDragState.top + dy));
    root.style.left = `${nextLeft}px`;
    root.style.top = `${nextTop}px`;
    root.style.right = "auto";
  }

  function onMiniDragEnd() {
    if (miniDragState?.moved) {
      root.dataset.miniDragging = "1";
      setTimeout(() => {
        root.dataset.miniDragging = "";
      }, 0);
    }
    miniDragState = null;
    document.removeEventListener("mousemove", onMiniDragMove);
    document.removeEventListener("mouseup", onMiniDragEnd);
  }

  function minimizePanel() {
    const rect = root.getBoundingClientRect();
    const nextLeft = Math.max(VIEWPORT_GAP, Math.min(window.innerWidth - MINI_WIDTH - VIEWPORT_GAP, rect.right - MINI_WIDTH));
    const nextTop = Math.max(VIEWPORT_GAP, Math.min(window.innerHeight - MINI_HEIGHT - VIEWPORT_GAP, rect.top));
    root.dataset.expandedWidth = root.style.width || "";
    root.dataset.expandedPanelHeight = panelEl.style.height || "";
    root.dataset.expandedBodyHeight = bodyEl.style.height || "";
    root.dataset.expandedBodyMaxHeight = bodyEl.style.maxHeight || "";
    root.dataset.miniDragging = "";
    root.style.left = `${nextLeft}px`;
    root.style.top = `${nextTop}px`;
    root.style.right = "auto";
    root.style.width = `${MINI_WIDTH}px`;
    panelEl.style.height = "";
    bodyEl.style.height = "";
    bodyEl.style.maxHeight = "";
    root.classList.add("is-minimized");
  }

  function expandPanel() {
    const miniRect = root.getBoundingClientRect();
    root.classList.remove("is-minimized");
    root.style.width = root.dataset.expandedWidth || "min(1080px, calc(100vw - 24px))";
    panelEl.style.height = root.dataset.expandedPanelHeight || "";
    bodyEl.style.height = root.dataset.expandedBodyHeight || "";
    bodyEl.style.maxHeight = root.dataset.expandedBodyMaxHeight || "";
    keepExpandedPanelInViewport(miniRect.right);
  }

  function showAutoCapsule() {
    const nextLeft = Math.max(VIEWPORT_GAP, window.innerWidth - MINI_WIDTH - AUTO_MINI_RIGHT);
    const nextTop = Math.max(VIEWPORT_GAP, Math.min(window.innerHeight - MINI_HEIGHT - VIEWPORT_GAP, AUTO_MINI_TOP));
    root.dataset.expandedWidth = "";
    root.dataset.expandedPanelHeight = "";
    root.dataset.expandedBodyHeight = "";
    root.dataset.expandedBodyMaxHeight = "";
    root.dataset.miniDragging = "";
    root.style.left = `${nextLeft}px`;
    root.style.top = `${nextTop}px`;
    root.style.right = "auto";
    root.style.width = `${MINI_WIDTH}px`;
    panelEl.style.height = "";
    bodyEl.style.height = "";
    bodyEl.style.maxHeight = "";
    root.classList.add("is-minimized");
  }

  function keepExpandedPanelInViewport(anchorRight = null) {
    const rect = root.getBoundingClientRect();
    const desiredLeft = Number.isFinite(anchorRight) ? anchorRight - rect.width : rect.left;
    const maxLeft = Math.max(VIEWPORT_GAP, window.innerWidth - rect.width - VIEWPORT_GAP);
    const maxTop = Math.max(VIEWPORT_GAP, window.innerHeight - rect.height - VIEWPORT_GAP);
    const nextLeft = Math.max(VIEWPORT_GAP, Math.min(desiredLeft, maxLeft));
    const nextTop = Math.max(VIEWPORT_GAP, Math.min(rect.top, maxTop));
    root.style.left = `${Math.round(nextLeft)}px`;
    root.style.top = `${Math.round(nextTop)}px`;
    root.style.right = "auto";
  }

  let resizeState = null;
  resizeHandleEl.addEventListener("mousedown", (event) => {
    const rootRect = root.getBoundingClientRect();
    const panelRect = panelEl.getBoundingClientRect();
    resizeState = {
      startX: event.clientX,
      startY: event.clientY,
      width: panelRect.width,
      height: panelRect.height,
      left: rootRect.left,
      top: rootRect.top
    };
    document.addEventListener("mousemove", onResizeMove);
    document.addEventListener("mouseup", onResizeEnd);
    event.preventDefault();
    event.stopPropagation();
  });

  function applyPanelSize(width, height, left, top) {
    root.style.width = `${Math.round(width)}px`;
    root.style.left = `${Math.round(left)}px`;
    root.style.top = `${Math.round(top)}px`;
    root.style.right = "auto";
    panelEl.style.height = `${Math.round(height)}px`;
    bodyEl.style.height = "";
    bodyEl.style.maxHeight = "";
  }

  function onResizeMove(event) {
    if (!resizeState) {
      return;
    }

    const edgeGap = VIEWPORT_GAP;
    const minWidth = Math.min(680, window.innerWidth - 20);
    const minHeight = 390;
    const maxWidth = Math.max(minWidth, window.innerWidth - edgeGap * 2);
    const maxHeight = Math.max(minHeight, window.innerHeight - edgeGap * 2);
    const nextWidth = Math.max(minWidth, Math.min(maxWidth, resizeState.width + event.clientX - resizeState.startX));
    const nextHeight = Math.max(minHeight, Math.min(maxHeight, resizeState.height + event.clientY - resizeState.startY));
    const nextLeft = Math.max(edgeGap, Math.min(resizeState.left, window.innerWidth - nextWidth - edgeGap));
    const nextTop = Math.max(edgeGap, Math.min(resizeState.top, window.innerHeight - nextHeight - edgeGap));

    applyPanelSize(nextWidth, nextHeight, nextLeft, nextTop);
  }

  function onResizeEnd() {
    resizeState = null;
    document.removeEventListener("mousemove", onResizeMove);
    document.removeEventListener("mouseup", onResizeEnd);
  }

  render();
  showAutoCapsule();
})();
