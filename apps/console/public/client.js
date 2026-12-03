const tokenKey = 'perennis-console-token';
const tokenFragment = /^#token=([A-Za-z0-9_-]+)$/.exec(location.hash);
let token = tokenFragment?.[1];
try {
  if (token) sessionStorage.setItem(tokenKey, token);
  else token = sessionStorage.getItem(tokenKey);
} catch { /* 浏览器限制存储时，当前页面仍可使用链接中的令牌。 */ }
if (tokenFragment) history.replaceState(null, '', location.pathname);

export const hasToken = Boolean(token);

export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

export async function fetchApi(path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(path, {
    method, signal, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    if (response.status === 401) document.getElementById('gate').hidden = false;
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || `请求失败（${response.status}）`);
    error.field = data.field;
    throw error;
  }
  return response;
}

export const api = async (path, options) => (await fetchApi(path, options)).json();
export const post = (path, body = {}) => api(path, { method: 'POST', body });
export const localTime = (value) => value == null ? '—' : new Date(value).toLocaleString('zh-CN', { hour12: false });
export const empty = (text = '暂无数据') => h('p', { class: 'ops-empty', text });
export const errorText = (error) => h('p', { class: 'ops-error', role: 'alert', text: error.message });
export const json = (value) => h('pre', { class: 'ops-code', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) });
export const details = (title, child) => h('details', {}, h('summary', { text: title }), child);
export const section = (title, ...content) => h('section', { class: 'ops-card' }, h('h2', { text: title }), content);
export const route = (id, page, part) => `#/${id}/${page}${part === undefined ? '' : `/${encodeURIComponent(part)}`}`;
export const label = (name, control) => h('label', { class: 'ops-field' }, h('span', { text: name }), control);
export const button = (title, action) => {
  const control = h('button', { type: 'button', text: title });
  control.addEventListener('click', action);
  return control;
};

export async function download(path, body, name) {
  const response = await fetchApi(path, { method: 'POST', body });
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = h('a', { href: objectUrl, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export function table(columns, rows, message) {
  if (!rows.length) return empty(message);
  return h('div', { class: 'ops-table' }, h('table', {},
    h('thead', {}, h('tr', {}, columns.map((title) => h('th', { scope: 'col', text: title })))),
    h('tbody', {}, rows.map((row) => h('tr', {}, row.map((cell) => h('td', {}, cell ?? '—')))))));
}

export function bindForm(form, result, action) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = event.submitter;
    if (submit) submit.disabled = true;
    result.replaceChildren();
    try { await action(Object.fromEntries(new FormData(form))); }
    catch (error) { result.replaceChildren(errorText(error)); }
    finally { if (submit) submit.disabled = false; }
  });
}

export function chart(title, points, { min = 0, max = 1, diagonal = false } = {}) {
  if (!points.length) return empty('暂无足够的历史数据');
  const svg = (tag, props) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(props)) node.setAttribute(key, value);
    return node;
  };
  const node = svg('svg', { viewBox: '0 0 360 130', class: 'ops-chart', role: 'img', 'aria-label': title });
  node.append(svg('path', { d: 'M24 10 V110 H348', class: 'ops-chart-axis' }));
  if (diagonal) node.append(svg('path', { d: 'M24 110 L348 10', class: 'ops-chart-reference' }));
  const coordinates = points.map(([x, y]) => [24 + 324 * x, 110 - 100 * (y - min) / (max - min || 1)]);
  node.append(svg('polyline', { points: coordinates.map((point) => point.join(',')).join(' '), class: 'ops-chart-data' }));
  for (const [cx, cy] of coordinates) node.append(svg('circle', { cx, cy, r: 3, class: 'ops-chart-dot' }));
  return node;
}

export const percent = (value) => value == null ? '—' : `${(value * 100).toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%`;
export const outcome = (value) => value == null ? '—' : value ? '成功' : '未成功';
