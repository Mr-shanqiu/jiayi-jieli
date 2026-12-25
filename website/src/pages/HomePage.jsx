import React, { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { MapPin, Heart, MagnifyingGlass, CaretLeft, CaretRight } from "@phosphor-icons/react";
import { api } from "../api/client.js";
import { SiteHeader, SiteFooter } from "../components/SiteChrome.jsx";
import { useAuth } from "../auth/AuthContext.jsx";
import { DressCard, formatFen } from "../components/DressCard.jsx";
import "@fontsource-variable/noto-serif-sc";

/**
 * 首页：首屏横向画册（自动轮播，一屏一事），下方接目录、流程与故事。
 *
 * 约定：
 * - 首屏自动轮播：打开页面后按固定节奏左右切换；点箭头/圆点/方向键是手动切换，
 *   手动操作后停一个完整周期再继续。滚轮永远只做页面上下滚动，与画册无关。
 * - 页头在画册上方独立成白色条，画册从页头下方开始，图片不被任何横条切开。
 * - 画册内容全部来自 /api/v1/home；没有真实精选时只保留引导屏，不伪造礼服或统计。
 * - 触控板横向滑动、两侧箭头与分页点仍可用；窄屏（≤820px）改为纵向堆叠、不轮播。
 */
const CHAPTER_LABELS = {
  WEDDING_DRESS: "白婚纱",
  CHINESE_BRIDAL: "中式嫁衣",
  TOAST_DRESS: "敬酒礼服",
};

/** 自动轮播节奏（毫秒）。 */
const AUTOPLAY_MS = 5000;

const FALLBACK_CHAPTERS = [
  {
    key: "WEDDING_DRESS",
    title: ["把这一刻，", "留给纯粹的自己。"],
    caption: "纯粹如初",
    image: "/images/white-gown.webp",
  },
  {
    key: "CHINESE_BRIDAL",
    title: ["一针一线，", "都是好意头。"],
    caption: "锦绣良缘",
    image: "/images/red-gown.webp",
  },
  {
    key: "TOAST_DRESS",
    title: ["举杯之间，", "自有光芒。"],
    caption: "温柔闪耀",
    image: "/images/champagne-gown.webp",
  },
];

export function HomePage() {
  const { user } = useAuth();
  const demo = import.meta.env.MODE === "demo";
  const lendPath = demo || user ? "/lend/new" : "/login?from=/lend/new";
  const [stopped, setStopped] = useState(false);
  const [home, setHome] = useState(null);
  const [state, setState] = useState("loading");
  const [slide, setSlide] = useState(0);
  const scrollerRef = useRef(null);
  const slideRefs = useRef([]);

  useEffect(() => {
    let active = true;
    api
      .home()
      .then((result) => {
        if (!active) return;
        setHome(result.data);
        setState("ready");
      })
      .catch(() => active && setState("error"));
    return () => {
      active = false;
    };
  }, []);

  const featured = home?.featuredDresses ?? [];
  const hasFeatured = state === "ready" && featured.length > 0;
  // 幻灯片：0=主视觉，1..n=每件礼服，最后=进入目录。
  const slideCount = 1 + featured.length + 1;

  const animRef = useRef(0);

  const goToSlide = useCallback((index) => {
    const el = scrollerRef.current;
    if (!el) return;
    const clamped = Math.max(0, Math.min(index, slideRefs.current.length - 1));
    const target = clamped * el.clientWidth;

    // 后台标签页（rAF 被节流）或用户偏好减少动态效果：直接就位，不播动画。
    if (
      document.visibilityState !== "visible" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      cancelAnimationFrame(animRef.current);
      el.scrollLeft = target;
      return;
    }

    const start = el.scrollLeft;
    const distance = target - start;
    if (Math.abs(distance) < 1) return;
    cancelAnimationFrame(animRef.current);
    // 动画期间关掉 mandatory 吸附：否则中间帧会被吸附弹回原屏，动画看起来像没发生。
    el.style.scrollSnapType = "none";
    const duration = 560;
    let startTs = 0;
    function step(ts) {
      if (!startTs) startTs = ts;
      const t = Math.min(1, (ts - startTs) / duration);
      const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2; // easeInOutQuad
      el.scrollLeft = start + distance * eased;
      if (t < 1) {
        animRef.current = requestAnimationFrame(step);
      } else {
        el.style.scrollSnapType = "";
      }
    }
    animRef.current = requestAnimationFrame(step);
  }, []);

  // 滚轮不参与画册：滚轮永远只做页面本身的上下滚动。
  // （此前试过用滚轮翻屏，与「打开即自动轮播、点击才切换」冲突，已移除。）

  // 自动轮播：每 5 秒翻到下一屏，到最后一屏回到第一屏。
  // 手动切换（箭头/圆点/方向键）后暂停一个周期，避免「点了却被自动切走」。
  const [paused, setPaused] = useState(false);
  const pauseTimer = useRef(0);

  const requestSlide = useCallback(
    (index) => {
      // 手动入口统一走这里：翻屏并暂停自动轮播一个周期。
      setPaused(true);
      window.clearTimeout(pauseTimer.current);
      pauseTimer.current = window.setTimeout(() => setPaused(false), AUTOPLAY_MS);
      goToSlide(index);
    },
    [goToSlide],
  );

  useEffect(() => {
    if (paused || stopped) return;
    // 用户偏好减少动态效果时不自动轮播（滚动行为也已被关掉，跳屏会显得突兀）。
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => {
      const el = scrollerRef.current;
      if (!el || document.hidden || window.innerWidth <= 820 || el.contains(document.activeElement)) return;
      // 画册完全离开视口后不再轮播，省电也不打扰下方阅读。
      const rect = el.getBoundingClientRect();
      if (rect.bottom <= 0 || rect.top >= window.innerHeight) return;
      const current = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
      const next = current + 1 >= slideRefs.current.length ? 0 : current + 1;
      goToSlide(next);
    }, AUTOPLAY_MS);
    return () => window.clearInterval(timer);
  }, [paused, stopped, goToSlide, slideCount]);

  // 方向键翻页。
  useEffect(() => {
    function onKey(event) {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      requestSlide(slide + (event.key === "ArrowRight" ? 1 : -1));
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [slide, requestSlide]);

  // 用横向位置反推当前屏，供分页点与页头状态使用。
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    let frame = 0;
    function onScroll() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const index = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
        setSlide(index);
      });
    }
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [slideCount]);

  return (
    <>
      <button
        className="skip-link"
        onClick={() => {
          document.getElementById("collection").focus();
        }}
      >
        跳转到礼服列表
      </button>
      <SiteHeader current="home" variant="overlay" />

      <section className="showcase" aria-roledescription="画册" aria-label="嫁衣接力">
        <div className="showcase-track" ref={scrollerRef}>
          {/* 第一屏：主视觉。 */}
          <article
            className="showcase-slide showcase-hero"
            ref={(el) => (slideRefs.current[0] = el)}
            aria-label="首页主视觉"
          >
            <picture>
              <source
                media="(max-width: 820px)"
                srcSet={import.meta.env.BASE_URL + "images/white-gown.webp"}
              />
              <img
                className="showcase-photo"
                src={import.meta.env.BASE_URL + "images/hero.webp"}
                alt="新娘身穿白色缎面婚纱，裙摆铺展在明亮的石阶前"
                fetchPriority="high"
              />
            </picture>
            <div className="showcase-hero-copy">
              <h1>
                一件嫁衣，<span>不止一次幸福。</span>
              </h1>
              <p>免租金借婚服，归还后按实结算清洗费。</p>
              <div className="showcase-actions">
                <Link className="button primary" to="/dresses">
                  寻找我的嫁衣
                </Link>
                <Link className="underlined" to={lendPath}>
                  我想出借
                </Link>
              </div>
            </div>
          </article>

          {/* 中间屏：每件真实礼服一屏，左右交替，保持画册节奏。 */}
          {featured.map((dress, index) => (
            <article
              className={`showcase-slide showcase-dress ${index % 2 ? "reversed" : ""}`}
              key={dress.id}
              ref={(el) => (slideRefs.current[index + 1] = el)}
              aria-label={`${CHAPTER_LABELS[dress.category] ?? "嫁衣"}：${dress.title}`}
            >
              <div className="showcase-dress-image">
                {dress.coverUrl ? (
                  <img src={dress.coverUrl} alt={dress.title} loading={index === 0 ? "eager" : "lazy"} />
                ) : (
                  <span className="tile-placeholder">暂无照片</span>
                )}
                <span className="image-caption">
                  {dress.sizeLabels?.length ? `${dress.sizeLabels.join(" / ")} 码` : "尺码待确认"}
                </span>
              </div>
              <div className="showcase-dress-copy">
                <p className="eyebrow">{CHAPTER_LABELS[dress.category] ?? dress.category}</p>
                <h2>{dress.title}</h2>
                <p className="showcase-description">
                  {demo
                    ? dress.story
                    : dress.availabilityLabel === "可申请"
                      ? "清洁完好，等待下一次被穿上。费用在下单前逐项列明。"
                      : `当前状态：${dress.availabilityLabel}。可以先收藏，等档期空出再申请。`}
                </p>
                <div className="showcase-meta">
                  <span>
                    <MapPin size={16} />
                    {dress.cityName ?? "城市待补充"}
                  </span>
                  <span>清洗费上限 ¥{formatFen(dress.cleaningCapFen)}</span>
                  <span>
                    {dress.depositFen > 0 ? `押金 ¥${formatFen(dress.depositFen)}（可退）` : "免押金"}
                  </span>
                </div>
                <Link className="button primary" to={`/dresses/${dress.id}`}>
                  看看这件嫁衣
                </Link>
                <div className="owner-note">
                  <span>衣主 · {dress.owner.nickname}</span>
                  <p>
                    {demo
                      ? "示例故事 · 试着为它写下下一段接力记录"
                      : `已完成接力 ${dress.owner.completedCount} 次。`}
                  </p>
                </div>
              </div>
            </article>
          ))}

          {/* 最后一屏：收束并把人送进目录。 */}
          <article
            className={"showcase-slide showcase-final" + (hasFeatured ? " with-featured" : "")}
            ref={(el) => (slideRefs.current[1 + featured.length] = el)}
            aria-label="进入礼服目录"
          >
            <div className="showcase-final-inner">
              {state === "loading" && <p className="muted">正在读取礼服…</p>}
              {state === "error" && (
                <>
                  <h2>暂时没能读到礼服</h2>
                  <p className="muted">网络似乎不太顺畅，稍后刷新即可；也可以先看看借用流程。</p>
                  <div className="showcase-actions">
                    <button className="button secondary" onClick={() => window.location.reload()}>
                      重新加载
                    </button>
                    <Link className="underlined" to="/how-it-works">
                      了解借用流程
                    </Link>
                  </div>
                </>
              )}
              {state === "ready" && !hasFeatured && (
                <>
                  <MagnifyingGlass size={30} />
                  <h2>第一批嫁衣正在整理</h2>
                  <p className="muted">还没有通过审核的礼服公开展示。我们不会用示例图片冒充真实库存。</p>
                  <div className="showcase-actions">
                    <Link className="button secondary" to="/how-it-works">
                      了解借用流程
                    </Link>
                    <Link className="button primary" to={lendPath}>
                      分享我的嫁衣
                    </Link>
                  </div>
                </>
              )}
              {hasFeatured && (
                <>
                  <p className="eyebrow">为你的婚期，挑选一份心意</p>
                  <h2>找到属于你的那一件</h2>
                  <p className="muted">看好尺寸、婚期与费用，再决定借哪一件。</p>
                  <div className="showcase-actions">
                    <Link className="button primary" to="/dresses">
                      查看全部礼服
                    </Link>
                    <Link className="underlined" to={lendPath}>
                      我想出借
                    </Link>
                  </div>
                </>
              )}
            </div>
          </article>
        </div>

        {/* 翻页控件：两侧箭头 + 底部白带里的分页点。 */}
        <div className="showcase-controls">
          <button
            className="showcase-arrow"
            onClick={() => requestSlide(slide - 1)}
            disabled={slide === 0}
            aria-label="上一屏"
          >
            <CaretLeft size={20} />
          </button>
          <button
            className="showcase-arrow"
            onClick={() => requestSlide(slide + 1)}
            disabled={slide >= slideCount - 1}
            aria-label="下一屏"
          >
            <CaretRight size={20} />
          </button>
        </div>

        <div className="showcase-dots" role="group" aria-label="画册分页">
          {Array.from({ length: slideCount }, (_, index) => (
            <button
              key={index}
              className={index === slide ? "active" : ""}
              onClick={() => requestSlide(index)}
              aria-pressed={index === slide}
              aria-label={`第 ${index + 1} 屏`}
            />
          ))}
          <button className="playback" onClick={() => setStopped(!stopped)}>
            {stopped ? "继续轮播" : "暂停轮播"}
          </button>
        </div>
      </section>

      <main id="top">
        <section id="story" className="story container">
          <div>
            <p className="eyebrow">从我们自己的嫁衣开始</p>
            <h2>
              婚礼只有一天，
              <br />
              幸福可以走得更远。
            </h2>
          </div>
          <div>
            <p>结婚时，我们认真挑选了一件嫁衣。婚礼结束后，它就一直留在衣柜里。</p>
            <p>
              我们想，如果它还能陪另一个女孩走过人生中重要的一天，该有多好。于是，我们决定把它借出去，从这一件开始。
            </p>
            <Link className="text-link" to="/about">
              关于嫁衣接力
            </Link>
          </div>
        </section>
        <section className="collection container" tabIndex={-1} id="collection">
          <div className="section-heading">
            <div>
              <p className="eyebrow">为你的婚期，挑选一份心意</p>
              <h2>找到属于你的那一件</h2>
            </div>
            <Link className="save-filter" to="/me/favorites">
              <Heart />
              我的心愿单
            </Link>
          </div>
          <DressPreviewGrid />
          <div className="browse-more">
            <Link className="button secondary" to="/dresses">
              按婚期、尺码寻找嫁衣
            </Link>
          </div>
        </section>

        <section id="guide" className="guide">
          <div className="container">
            <div className="section-heading">
              <div>
                <p className="eyebrow">让借用简单，让心意安心</p>
                <h2>一份幸福，如何接力</h2>
              </div>
              <span>申请通过后，再支付费用</span>
            </div>
            <div className="steps">
              {(home?.howItWorks ?? []).map((item) => (
                <div className="step" key={item.step}>
                  <span>{String(item.step).padStart(2, "0")}</span>
                  <h3>{item.title}</h3>
                  <p>{item.body}</p>
                </div>
              ))}
            </div>
            <div className="assurance">
              <h3>暂付的金额，最后花了多少？</h3>
              <p>
                以一件白纱为例，暂付 328 元，含清洗费上限 128 元和押金 200 元。若实际清洗 98
                元，验收无争议后共退 230 元，最终花费 98 元。
              </p>
              <Link className="text-link" to="/fees">
                查看费用与退款规则
              </Link>
            </div>
            <div className="faq">
              <details>
                <summary>免费借用，需要承担哪些费用？</summary>
                <p>
                  嫁衣本身不收取租金。清洗费上限、可退押金与往返运费会在申请前逐项列明，衣主确认后再支付。
                  标准往返运费由衣主承担。清洗费按实结算，多退不补。
                </p>
              </details>
              <details>
                <summary>怎么知道嫁衣是否合身？</summary>
                <p>
                  请以礼服详情里的实测胸围、腰围和可调范围为准，标注尺码仅供初步筛选。申请时填写自己的尺寸，由衣主进一步确认；未经同意请勿改衣。
                </p>
              </details>
              <details>
                <summary>我也想把自己的嫁衣借出去。</summary>
                <p>
                  正式出借需先登录并完成实名核验，再提交照片、尺寸、衣况和可借档期。审核通过后才会公开，衣服仍归你所有。
                </p>
                <Link className="text-link" to={lendPath}>
                  {demo ? "体验出借流程" : "登记我的嫁衣"}
                </Link>
              </details>
            </div>
          </div>
        </section>

        <section className="invitation container">
          <h2>衣柜里的那件嫁衣，还想再穿一次吗？</h2>
          <Link className="button primary" to={lendPath}>
            {demo ? "体验出借" : "分享我的嫁衣"}
          </Link>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}

/** 首页底部的真实目录预览：只展示后端返回的条目，空则给出可理解的空态。 */
function DressPreviewGrid() {
  const [items, setItems] = useState(null);
  const [state, setState] = useState("loading");

  useEffect(() => {
    let active = true;
    api
      .dresses({ limit: 6 })
      .then((result) => {
        if (!active) return;
        setItems(result.data.items);
        setState("ready");
      })
      .catch(() => active && setState("error"));
    return () => {
      active = false;
    };
  }, []);

  if (state === "loading") return <p className="muted">正在读取礼服…</p>;
  if (state === "error") return <p className="muted">礼服列表暂时读取失败，请稍后刷新。</p>;
  if (!items || items.length === 0) {
    return (
      <div className="empty-state">
        <MagnifyingGlass size={36} />
        <h3>暂时还没有公开的礼服</h3>
        <p>礼服通过审核并开放申请后才会出现在目录里。</p>
        <Link className="button secondary" to="/how-it-works">
          先了解借用流程
        </Link>
      </div>
    );
  }
  return (
    <div className="dress-grid">
      {items.map((dress) => (
        <DressCard key={dress.id} dress={dress} />
      ))}
    </div>
  );
}

export { CHAPTER_LABELS, FALLBACK_CHAPTERS };
