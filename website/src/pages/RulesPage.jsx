import React from "react";
import { Link } from "react-router-dom";
import { SiteHeader, SiteFooter } from "../components/SiteChrome.jsx";

/**
 * 规则页统一骨架。文案与正式规则版本绑定（G-02），
 * 在正式文本生效前明确标注“草案”，不冒充已生效条款。
 */
const PAGES = {
  "how-it-works": {
    title: "如何借用",
    intro: "从挑选到归还，每一步都写清楚费用与责任，申请通过后才需要付款。",
    sections: [
      {
        heading: "1. 找到嫁衣并确认尺寸",
        body: "礼服详情页会列出实测胸围、腰围、衣长、适合身高、配件和瑕疵说明。标注尺码只用于初步筛选，请以自己的实测尺寸为准。",
      },
      {
        heading: "2. 提交申请",
        body: "填写使用开始与结束日期、交付方式、收件地址或同城区域，以及使用说明。申请提交不等于借用成功，衣主会在 48 小时内处理。",
      },
      {
        heading: "3. 衣主确认与支付",
        body: "衣主同意后会生成待支付订单并锁定档期。订单保留 24 小时，超时未支付会自动释放，让给下一位申请人。",
      },
      {
        heading: "4. 收衣、使用与归还",
        body: "收到后核对衣况与配件并上传交接照片。使用期结束按约定寄回或同城归还，衣主验收通过后押金退回。",
      },
      {
        heading: "5. 清洗与差价",
        body: "礼服归还后按衣主要求清洗。清洗费上限在申请前列出，实际费用低于预收的部分退回，高于上限的部分由衣主承担。",
      },
    ],
  },
  fees: {
    title: "费用说明",
    intro: "借用本身不收取租金。清洗与押金规则如下，金额以订单确认为准。",
    sections: [
      {
        heading: "清洗费上限 0–300 元",
        body: "衣主在发布时设定清洗费上限。申请前就能看到这个上限，支付时按上限预收，清洗完成后按实际凭证结算差额。",
      },
      {
        heading: "押金 0 / 200 / 500 元（可退）",
        body: "押金档位由衣主选择，与礼服约定价值匹配。验收通过且没有损坏争议时全额退回；有争议时按双方确认的方案处理。",
      },
      {
        heading: "标准往返运费由衣主承担",
        body: "这是本版默认规则，目的是让借用者只承担清洗费用。同城交付方式下不产生运费。",
      },
      {
        heading: "示例",
        body: "清洗上限 128 元 + 押金 200 元 = 本次暂付 328 元。若实际清洗 98 元，退回 30 元；验收通过后退回押金 200 元。",
      },
    ],
  },
  about: {
    title: "关于我们",
    intro: "让被珍惜过的嫁衣，继续被珍惜。",
    sections: [
      {
        heading: "我们在做什么",
        body: "嫁衣接力是一个共享平台：衣主免费出借婚礼当天穿过的嫁衣，借用者承担清洗费用与可退押金。衣服始终归衣主所有。",
      },
      {
        heading: "我们不做什么",
        body: "不做高端租赁商城，不收取租金，不加收平台抽佣，也不会用示例图片冒充真实库存或编造成功案例。",
      },
      {
        heading: "当前阶段",
        body: "开发与试运行中。正式开放公众借用需要完成运营主体、规则文本、资金渠道与首批真实礼服等条件，未完成前不开放正式收款。",
      },
    ],
  },
  help: {
    title: "帮助与联系",
    intro: "遇到问题先看常见问题；需要人工处理时，请通过正式渠道联系运营。",
    sections: [
      {
        heading: "订单与退款",
        body: "订单详情页会显示当前状态、下一步动作与截止时间。退款状态以服务端核验的渠道结果为准，页面不会把“已提交”显示成“已到账”。",
      },
      {
        heading: "账号与安全",
        body: "可以在「账号与安全」查看登录设备、退出其他设备、更换手机号或提交注销申请。注销前需要处理完进行中的订单与退款。",
      },
      {
        heading: "联系方式",
        body: "正式客服电话与邮箱将在运营主体确定后公布。在此之前，页面不会展示未经确认的联系方式。",
      },
    ],
  },
};

export function RulesPage({ page }) {
  const demo = import.meta.env.MODE === "demo";
  const content =
    demo && page === "help"
      ? {
          title: "体验指南",
          intro: "所有礼服、衣主、档期和款项均为示例。请勿填写真实联系方式。",
          sections: [
            {
              heading: "怎样体验借用？",
              body: "在目录中选一件礼服，选择 14 至 180 天后的婚期，连续使用最多 7 天。寄送与清洗也占用档期。提交后按提示模拟暂付、签收、归还和退款。",
            },
            {
              heading: "怎样当一次衣主？",
              body: "从「分享嫁衣」选择示例礼服，自定清洗上限与押金。模拟上架后生成一条示例申请，可以同意或婉拒。礼服仅自己可见。",
            },
            {
              heading: "体验记录在哪里？",
              body: "在「我的体验」继续之前的模拟订单，或打开「我的心愿单」查看收藏。进度保存在当前标签页，关闭后可能丢失。点击「重置体验」并确认即可清空记录。",
            },
          ],
        }
      : (PAGES[page] ?? PAGES["how-it-works"]);
  return (
    <>
      <SiteHeader current={page} />
      <main className="rules-page" id="top">
        <div className="container narrow-container">
          <Link className="text-link back-link" to="/">
            返回首页
          </Link>
          <h1>{content.title}</h1>
          <p className="muted">{content.intro}</p>
          {demo && page === "help" ? (
            <Link className="text-link" to="/me">
              进入我的体验
            </Link>
          ) : (
            <p className="draft-badge">草案版本 · 正式规则生效前仅供参考</p>
          )}
          {content.sections.map((section) => (
            <section key={section.heading}>
              <h2>{section.heading}</h2>
              <p>{section.body}</p>
            </section>
          ))}
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
