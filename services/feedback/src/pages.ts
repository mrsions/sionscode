import { pageSize, type Feature, type Policy, type Survey } from "./store"

const decisions = {
  auto: "자동 판단",
  default: "기본 기능으로 채택",
  improve: "보완 진행",
  optional: "선택 기능으로 유지",
  remove: "목록에서 빼고 제거 예정",
}
const reasons = { improve: "보완", optional: "선택 기능 유지", remove: "제거", other: "기타" }

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

function page(title: string, content: string, admin: boolean) {
  return `<!doctype html><html lang="ko"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escape(title)} · Sionscode</title>
  <style>
  :root{color-scheme:light dark;--fg:#19212c;--bg:#f5f7fa;--paper:white;--line:#dbe1ea;--accent:#2851bf;--muted:#566377}
  @media(prefers-color-scheme:dark){:root{--fg:#f1f4fc;--bg:#101218;--paper:#191d25;--line:#333945;--accent:#9ebaff;--muted:#b0bbcd}}
  *{box-sizing:border-box}body{background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,sans-serif;margin:auto;max-width:940px;padding:20px 16px 60px;word-break:keep-all;overflow-wrap:anywhere}
  nav,form,li,.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}nav,.row,li{justify-content:space-between}
  a{color:var(--accent);text-underline-offset:4px}nav a{padding-block:8px;text-decoration:none}a:hover{text-decoration:underline}
  h1{font-size:clamp(24px,5vw,32px);line-height:1.3;letter-spacing:-.04em;margin:30px 0 12px}h2{font-size:18px;margin:0 0 8px}
  p{margin:6px 0;color:var(--muted)}small,code,time{font-size:13px;color:var(--muted)}code{display:block}
  ul,section{background:var(--paper);border:1px solid var(--line);border-radius:14px;padding:0 20px;margin:18px 0}section,li{padding-block:16px}
  li+li{border-top:1px solid var(--line)}li>div:first-child{flex:1 1 220px}.score{display:flex;align-items:center;gap:16px;font-variant-numeric:tabular-nums;flex-wrap:wrap}
  .tag{color:var(--accent);font-weight:600;font-size:13px}label{display:flex;align-items:center;gap:6px}
  input,select,button{font:inherit;max-width:100%;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:8px 10px}
  button{background:var(--accent);color:var(--paper);border:none;padding-inline:16px;cursor:pointer}form{margin:14px 0 4px}
  blockquote{white-space:pre-wrap;margin:6px 0}article{border-top:1px solid var(--line);padding-block:12px}
  @media(max-width:600px){li{align-items:start;flex-direction:column;gap:6px}li>div:first-child{flex:auto}.score{font-size:14px;gap:10px}ul,section{padding-inline:14px}}
  </style></head><body>
  <nav><a href="/"><strong>Sionscode</strong> / 기능 의견</a><a href="/admin">${admin ? "관리 목록" : "관리자 로그인"} →</a></nav>
  <main><h1>${escape(title)}</h1>${content}</main></body></html>`
}

function status(feature: Feature) {
  if (feature.status === "default") return "기본 기능"
  if (feature.status === "review") return "기본 전환 검토"
  if (feature.status === "removed") return "제거 예정"
  if (feature.decision === "improve") return "보완 중"
  return "선택 기능"
}

function score(feature: Feature) {
  return `<div class="score"><span>좋아요 <b>${feature.likes}</b></span>
    <span>싫어요 <b>${feature.dislikes}</b></span><span class="tag">${status(feature)}</span></div>`
}

export function dashboard(data: { features: Feature[]; policy: Policy }, admin: boolean) {
  const { features, policy } = data
  const rows = features.map((item) => {
    const title = escape(item.title)
    const name = admin ? `<a href="/admin?feature=${item.key}">${title}</a>` : title
    return `<li><div><strong>${name}</strong><code>${item.scope === "server" ? "서버" : "앱"} · ${item.key}</code></div>
      ${score(item)}</li>`
  })
  const rules = admin
    ? `<form method="post" action="/admin/policy">
       <label>최소 좋아요 <input type="number" name="likes" min="1" max="1000000" required value="${policy.likes}"></label>
       <label>최소 비율 <input type="number" name="percent" min="50" max="100" required value="${policy.percent}">%</label>
       <button>기준 저장</button></form>
       <p>저장하면 자동 판단 중인 기능에 바로 적용합니다. 이미 채택한 기능은 각 기능에서 결정을 바꿀 수 있습니다.</p>`
    : `<p>좋아요가 ${policy.likes}표 이상이고 전체 투표의 ${policy.percent}% 이상이면 기본 기능으로 채택합니다.</p>`
  const intro = admin
    ? "기능 이름을 선택하면 비공개 설문을 읽고 처리 방향을 정할 수 있습니다."
    : "Sionscode 설정의 ‘기능 환경 설정’과 ‘실험 기능’에서 투표하세요. 설문과 추가 의견은 관리자만 볼 수 있습니다."
  return page(
    admin ? "기능 의견 관리" : "기능별 투표 현황",
    `
    <p>${intro}</p><section><h2>기본 기능 전환 기준</h2>${rules}
    <p>채택한 기능은 일반 옵션 목록에서 빠집니다. 서버에서 기본으로 꺼져 있거나 별도 전환 작업이 필요한 기능은 검토 후 업데이트로 적용합니다.</p></section>
    <ul>${rows.join("")}</ul>`,
    admin,
  )
}

export function detail(feature: Feature, entries: Survey[], current: number) {
  const options = Object.entries(decisions).map(
    ([value, label]) => `<option value="${value}"${value === feature.decision ? " selected" : ""}>${label}</option>`,
  )
  const responses = entries.map((entry) => {
    const time = new Date(entry.updated).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })
    return `<article><div class="row"><strong>${reasons[entry.choice]}</strong><time>${time} KST</time></div>
      ${entry.note ? `<blockquote>${escape(entry.note)}</blockquote>` : ""}</article>`
  })
  const link = (page: number, title: string) => `<a href="/admin?feature=${feature.key}&amp;page=${page}">${title}</a>`
  const other = feature.dislikes - feature.improve - feature.optional - feature.remove
  return page(
    feature.title,
    `
    <div class="row"><code>${feature.key}</code>${score(feature)}</div>
    <section><h2>처리 방향</h2>
      <p>보완 또는 선택 기능 유지를 선택하면 자동 전환을 보류합니다. 자동 판단으로 저장하면 현재 득표로 다시 평가합니다.</p>
      ${feature.eligible ? "" : "<p>기본 기능 채택 시 전환 검토 대상으로 표시합니다. 적용하려면 업데이트가 필요합니다.</p>"}
      <p>제거 예정 기능은 일반 목록에서 숨깁니다. 기존 설정과 실행 중인 서버는 유지되며 코드 제거는 별도 업데이트로 진행합니다.</p>
      <form method="post" action="/admin/decision"><input type="hidden" name="feature" value="${feature.key}">
      <select name="decision" aria-label="처리 방향">${options.join("")}</select><button>결정 저장</button></form></section>
    <section><h2>싫어요 설문 · 비공개</h2>
      <p>보완 ${feature.improve} · 선택 기능 유지 ${feature.optional} · 제거 ${feature.remove} · 기타 ${other}</p>
      ${responses.join("") || "<p>아직 응답이 없습니다.</p>"}
      <nav>${current > 1 ? link(current - 1, "이전") : ""}${current * pageSize < feature.dislikes ? link(current + 1, "다음") : ""}</nav>
    </section>`,
    true,
  )
}
