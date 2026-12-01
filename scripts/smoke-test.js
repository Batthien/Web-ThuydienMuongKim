// Kiểm tra nhanh toàn bộ trang + form + đăng nhập trên CSDL tạm:  npm run check
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-smoke-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DATA_DIR: path.join(tmp, 'data'), UPLOAD_DIR: path.join(tmp, 'uploads'),
  ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'smoke-test-password', SMTP_HOST: '',
});
const app = require('../server');

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`); if (!cond) failures++; };

(async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const req = async (p, opts = {}) => {
    const res = await fetch(base + p, { redirect: 'manual', ...opts, headers: { cookie, ...(opts.headers || {}) } });
    const set = res.headers.getSetCookie?.() || [];
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    return res;
  };
  const csrfFrom = (html) => (html.match(/name="_csrf" value="([^"]+)"/) || [])[1];

  console.log('Trang công khai');
  const pages = ['/vi', '/en', '/vi/gioi-thieu', '/en/about', '/vi/nha-may', '/en/power-plant', '/vi/co-dong', '/en/investors',
    '/vi/tin-tuc', '/en/news', '/vi/tuyen-dung', '/en/careers', '/vi/thu-vien', '/en/gallery', '/vi/lien-he', '/en/contact',
    '/vi/tin-tuc/ky-niem-10-nam-thanh-lap-cong-ty', '/en/news/ky-niem-10-nam-thanh-lap-cong-ty', '/sitemap.xml', '/robots.txt',
    '/vi/nha-may/muong-kim', '/vi/nha-may/muong-kim-2', '/vi/nha-may/phieng-luc', '/vi/nha-may/ho-bon-2', '/en/power-plant/muong-kim', '/en/power-plant/muong-kim-2'];
  for (const p of pages) {
    const r = await req(p);
    const body = await r.text();
    ok(r.status === 200 && !/undefined|NaN|\[object Object\]/.test(body.replace(/<script[\s\S]*?<\/script>/g, '')), `${r.status} ${p}`);
  }
  ok((await req('/')).status === 302, 'Trang gốc chuyển hướng theo ngôn ngữ');
  ok(!(await (await req('/vi')).text()).includes('id="ket-qua-sxkd"'), 'Trang chủ không còn biểu đồ kết quả SXKD');
  {
    const mk1 = await (await req('/vi/nha-may/muong-kim')).text();
    const mk2 = await (await req('/vi/nha-may/muong-kim-2')).text();
    const all = await (await req('/vi/nha-may')).text();
    ok(mk1.includes('Công trình thủy điện trên suối Nậm Mu') && !mk1.includes('Giới thiệu chung'), 'Trang Mường Kim chỉ có thông tin Mường Kim');
    ok(mk2.includes('12 MW') && !mk2.includes('Công trình thủy điện trên suối Nậm Mu'), 'Trang Mường Kim II chỉ có thông tin Mường Kim II');
    ok(all.includes('href="/vi/nha-may/muong-kim-2"') && !all.includes('12 MW · 3 tổ × 4 MW</dd>'), 'Trang Nhà máy chung có thẻ dẫn tới từng nhà máy');
    ok((await req('/vi/nha-may/khong-co')).status === 404, 'Nhà máy không tồn tại trả về 404');
  }
  ok((await req('/vi/khong-ton-tai')).status === 404, '404 cho trang không tồn tại');
  ok((await req('/en/gioi-thieu')).status === 404, '404 khi dùng slug sai ngôn ngữ');

  const postHtml = await (await req('/vi/tin-tuc/ky-niem-10-nam-thanh-lap-cong-ty')).text();
  ok(postHtml.includes('anniversary-post-01') && postHtml.includes('anniversary-post-06'), 'Bài kỷ niệm 10 năm có ảnh mới');
  ok(!(await (await req('/vi/thu-vien')).text()).includes('anniversary-post'), 'Ảnh riêng của bài không vào Thư viện');

  console.log('Form liên hệ');
  let html = await (await req('/vi/lien-he')).text();
  let csrf = csrfFrom(html);
  let r = await req('/vi/lien-he', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, name: 'A', email: 'x' }) });
  ok(r.status === 422, 'Báo lỗi khi dữ liệu sai (422)');
  r = await req('/vi/lien-he', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: 'sai', name: 'Nguyễn Văn A', email: 'a@b.vn', message: 'Xin chào công ty', consent: 'on' }) });
  ok(r.status === 403, 'Chặn khi CSRF sai (403)');
  r = await req('/vi/lien-he', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, name: 'Nguyễn Văn A', email: 'a@b.vn', phone: '0912 345 678', topic: 'partnership', message: 'Xin chào, tôi muốn hợp tác.', consent: 'on' }) });
  ok(r.status === 303, 'Gửi liên hệ hợp lệ (303)');

  console.log('Form ứng tuyển');
  html = await (await req('/en/careers')).text();
  csrf = csrfFrom(html);
  const fd = new FormData();
  fd.append('_csrf', csrf); fd.append('name', 'Tran B'); fd.append('email', 'b@c.com'); fd.append('consent', 'on');
  fd.append('cv', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), 'cv.pdf');
  r = await req('/en/careers', { method: 'POST', body: fd });
  ok(r.status === 303, 'Nộp hồ sơ kèm CV (303)');

  console.log('Quản trị');
  ok((await req('/admin')).status === 302, 'Chưa đăng nhập bị chuyển về /admin/login');
  html = await (await req('/admin/login')).text();
  csrf = csrfFrom(html);
  r = await req('/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, username: 'admin', password: 'smoke-test-password', next: '/admin' }) });
  ok(r.status === 302 && r.headers.get('location') === '/admin', 'Đăng nhập thành công');
  for (const p of ['/admin', '/admin/posts', '/admin/posts/new', '/admin/posts/1/edit', '/admin/jobs', '/admin/jobs/new', '/admin/documents', '/admin/documents/new', '/admin/production', '/admin/production/new', '/admin/production/1/edit', '/admin/messages', '/admin/messages/1', '/admin/messages/2', '/admin/settings', '/admin/account']) {
    const res = await req(p);
    ok(res.status === 200, `${res.status} ${p}`);
  }
  html = await (await req('/admin/documents/new')).text();
  csrf = csrfFrom(html);
  const doc = new FormData();
  doc.append('_csrf', csrf); doc.append('title_vi', 'Báo cáo tài chính 2025'); doc.append('category', 'financial'); doc.append('year', '2025'); doc.append('published_at', '2026-03-30');
  doc.append('file_upload', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'bctc-2025.pdf');
  r = await req('/admin/documents', { method: 'POST', body: doc });
  ok(r.status === 302, 'Tải tài liệu cổ đông');
  html = await (await req('/vi/co-dong?cat=financial')).text();
  ok(html.includes('Báo cáo tài chính 2025'), 'Tài liệu hiển thị ở trang Cổ đông');
  const docUrl = (html.match(/\/uploads\/docs\/[^"]+/) || [])[0];
  ok(docUrl && (await req(docUrl)).status === 200, 'Quản trị viên tải được tệp tài liệu cổ đông');
  r = await req('/admin/messages/2/attachment');
  ok(r.status === 200, 'Tải CV ứng viên');
  ok((await req('/uploads/cv/' + 'x.pdf')).status === 404, 'Thư mục CV không công khai');

  html = await (await req('/admin/production/new')).text();
  csrf = csrfFrom(html);
  const pf = new FormData();
  for (const [k, v] of Object.entries({ _csrf: csrf, year: '2026', plant_vi: 'Thủy điện Mường Kim', sort: '1', output_plan: '50 000 000', output_actual: '', revenue_plan: '70000,5', revenue_actual: '' })) pf.append(k, v);
  r = await req('/admin/production', { method: 'POST', body: pf });
  const saved = require('../src/db').db.prepare('SELECT * FROM production WHERE year = 2026').get();
  ok(r.status === 302 && saved && saved.output_actual === null && saved.output_plan === 50000000 && saved.revenue_plan === 70000.5, 'Lưu số liệu sản xuất (ô trống = chưa có số liệu)');

  console.log('Video chính của bài tin');
  {
    const vdir = path.join(process.env.UPLOAD_DIR, 'videos');
    fs.mkdirSync(vdir, { recursive: true });
    fs.writeFileSync(path.join(vdir, 'thu.mp4'), Buffer.alloc(4096, 1));
    const { db } = require('../src/db');
    db.prepare("UPDATE posts SET video = '/uploads/videos/thu.mp4' WHERE slug = 'ky-niem-10-nam-thanh-lap-cong-ty'").run();
    const vh = await (await req('/vi/tin-tuc/ky-niem-10-nam-thanh-lap-cong-ty')).text();
    ok(vh.includes('<video') && vh.includes('src="/uploads/videos/thu.mp4"') && vh.includes('poster="/media/anniversary/anniversary-04'), 'Bài có video chính hiện video ở đầu bài, ảnh đại diện làm ảnh chờ');
    const rr = await req('/uploads/videos/thu.mp4', { headers: { range: 'bytes=0-99' } });
    ok(rr.status === 206 && rr.headers.get('content-range') === 'bytes 0-99/4096', 'Tệp video hỗ trợ tua (HTTP 206)');
    const id = db.prepare("SELECT id FROM posts WHERE slug = 'ky-niem-10-nam-thanh-lap-cong-ty'").get().id;
    const eh = await (await req(`/admin/posts/${id}/edit`)).text();
    const vf = new FormData();
    for (const [k, v] of Object.entries({ _csrf: csrfFrom(eh), title_vi: 'Thử video', category: 'company', status: 'published', published_at: '2025-09-20', video: '/uploads/videos/khong-co.mp4' })) vf.append(k, v);
    const vr = await req(`/admin/posts/${id}`, { method: 'POST', body: vf });
    ok(vr.status === 422 && (await vr.text()).includes('Không tìm thấy tệp'), 'Không lưu đường dẫn video không tồn tại');
    db.prepare("UPDATE posts SET video = '' WHERE id = ?").run(id);
  }

  console.log('Báo cáo SXKD ngày');
  { const e = await (await req('/vi')).text(); ok(e.includes('Bảng sẽ hiển thị số liệu khi Công ty cập nhật') && e.includes('data-daily-form') && !e.includes('daily__latest'), 'Trang chủ có bảng SXKD ngày và thanh chọn ngày (chưa có số liệu)'); }
  html = await (await req('/admin/daily?date=2026-03-02')).text();
  csrf = csrfFrom(html);
  r = await req('/admin/daily', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, date: '2026-03-02', mk_output: '245.300', mk_revenue: '312,4', mk_water_level: '421,35', mk_output_plan: '50.000.000', pl_output: '100000' }) });
  html = await (await req('/admin/daily?date=2026-03-01')).text();
  r = await req('/admin/daily', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrfFrom(html), date: '2026-03-01', mk_output: '200000', mk_output_plan: '50.000.000' }) });
  {
    const rep = require('../src/lib/daily').report();
    const mk = rep.rows.find((x) => x.id === 'mk');
    ok(r.status === 302 && rep.date === '2026-03-02' && mk.output === 245300 && mk.revenue === 312.4 && mk.water_level === 421.35, 'Lưu số liệu ngày (dấu chấm hàng nghìn, dấu phẩy thập phân)');
    ok(mk.month_output === 445300 && mk.year_output === 445300 && Math.abs(mk.pct - 0.8906) < 0.001 && rep.total.output === 345300, 'Tính lũy kế tháng, năm, % kế hoạch và tổng cộng');
    const home = await (await req('/vi')).text();
    ok(home.includes('02/03/2026') && home.includes('245.300') && home.includes('445.300'), 'Trang chủ hiển thị số liệu ngày gần nhất');
    const back = await (await req('/vi?date=2026-03-01')).text();
    ok(back.includes('01/03/2026') && back.includes('200.000') && back.includes('data-daily-date="2026-03-02"') && back.includes('Mới nhất'), 'Xem lại số liệu ngày trước (?date=), có nút ngày sau và Mới nhất');
    const frag = await (await req('/en?partial=daily&date=2026-03-01')).text();
    ok(!frag.includes('<html') && frag.includes('daily__table') && frag.includes('Previous day') === false && frag.includes('Next day'), 'Tải riêng khối bảng SXKD (không có ngày trước ngày đầu tiên)');
    const none = await (await req('/vi?date=2026-02-15')).text();
    ok(none.includes('Chưa có số liệu sản xuất của ngày này'), 'Ngày không có số liệu hiện thông báo');
    ok((await req('/vi?date=khong-hop-le')).status === 200, 'Ngày không hợp lệ thì về ngày mới nhất');
  }

  console.log('Tiêu đề mục biểu đồ');
  html = await (await req('/vi')).text();
  ok(!html.includes('prod-source') && !html.includes('Nguồn: Báo cáo'), 'Trang chủ không còn dòng nguồn');
  html = await (await req('/admin/settings')).text();
  ok(html.includes('name="prod_title_vi"') && html.includes('<textarea id="s-prod_lead_en"'), 'Cấu hình có ô tiêu đề và giới thiệu');
  // Gửi lại toàn bộ giá trị hiện có, chỉ đổi tiêu đề & giới thiệu
  const sf = new URLSearchParams();
  for (const m of html.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) sf.set(m[1], m[2]);
  sf.set('prod_title_vi', 'Tiêu đề thử <nghiệm>');
  sf.set('prod_lead_vi', 'Giới thiệu thử nghiệm');
  sf.set('prod_title_en', '');
  r = await req('/admin/settings', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: sf });
  html = await (await req('/vi')).text();
  ok(r.status === 302 && !html.includes('Tiêu đề thử') && !html.includes('data-prod'), 'Trang chủ đã bỏ mục biểu đồ sản xuất');
  ok((await (await req('/admin/settings')).text()).includes('value="5200823899"'), 'Các cấu hình khác không bị mất');

  console.log('Căn chỉnh ảnh');
  html = await (await req('/vi')).text();
  ok(html.includes('/js/image-editor.js'), 'Quản trị viên có công cụ căn chỉnh ảnh');
  const token = (html.match(/data-csrf="([^"]+)"/) || [])[1];
  const framing = (body, t = token) => req('/admin/image-framing', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': t }, body: JSON.stringify(body) });
  r = await framing({ slot: 'gallery', image: '/media/plant/plant-03', x: 20, y: 70, zoom: 1.5 });
  ok(r.status === 200, 'Lưu căn chỉnh ảnh');
  let css = await (await req('/image-framing.css')).text();
  ok(css.includes('.mosaic__item img[src^="/media/plant/plant-03-"]') && css.includes('object-position: 20% 70%') && css.includes('scale(1.5)'), 'CSS áp dụng vị trí và độ phóng');
  ok((await framing({ slot: 'gallery', image: '/media/x"}body{display:none', x: 1, y: 1, zoom: 1 })).status === 400, 'Từ chối đường dẫn ảnh không hợp lệ');
  ok((await framing({ slot: 'gallery', image: '/media/plant/plant-03', x: 500, y: 1, zoom: 1 })).status === 400, 'Từ chối vị trí ngoài phạm vi');
  ok((await framing({ slot: 'nope', image: '/media/plant/plant-03', x: 1, y: 1, zoom: 1 })).status === 400, 'Từ chối loại khung không hợp lệ');
  ok((await framing({ slot: 'gallery', image: '/media/plant/plant-03', x: 1, y: 1, zoom: 1 }, 'sai')).status === 403, 'Chặn khi CSRF sai');
  r = await framing({ slot: 'gallery', image: '/media/plant/plant-03', reset: true });
  css = await (await req('/image-framing.css')).text();
  ok(r.status === 200 && !css.includes('plant-03'), 'Đặt lại căn chỉnh ảnh');

  console.log('Tài khoản & phân quyền');
  ok((await (await req('/vi')).text()).includes('/admin'), 'Website có nút Quản trị khi đã đăng nhập');
  ok((await req('/admin/users')).status === 200, '200 /admin/users');
  html = await (await req('/admin/users/new')).text();
  csrf = csrfFrom(html);
  const form = (o) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, ...o }) });
  r = await req('/admin/users', form({ username: 'Bad Name', password: 'short', confirm: 'x', role: 'editor' }));
  ok(r.status === 422, 'Báo lỗi khi tạo tài khoản sai (422)');
  r = await req('/admin/users', form({ username: 'bientap', display_name: 'Biên tập', password: 'editor-password-1', confirm: 'editor-password-1', role: 'editor' }));
  ok(r.status === 302, 'Tạo tài khoản Biên tập viên');
  r = await req('/admin/users', form({ username: 'codong', display_name: 'Cổ đông', password: 'holder-password-1', confirm: 'holder-password-1', role: 'shareholder', companies: 'mk' }));
  ok(r.status === 302, 'Tạo tài khoản Cổ đông');
  r = await req('/admin/users', form({ username: 'lanhdao', display_name: 'Lãnh đạo', password: 'leader-password-1', confirm: 'leader-password-1', role: 'leader' }));
  ok(r.status === 302, 'Tạo tài khoản Lãnh đạo');

  // --- Tài liệu của công ty Than Uyên ---
  html = await (await req('/admin/documents/new')).text();
  ok(html.includes('name="company"') && html.includes('Công ty cổ phần Thủy điện Than Uyên'), 'Tài liệu có ô chọn công ty');
  const doc2 = new FormData();
  doc2.append('_csrf', csrfFrom(html)); doc2.append('title_vi', 'Nghị quyết ĐHĐCĐ Than Uyên 2026'); doc2.append('company', 'tu');
  doc2.append('category', 'agm'); doc2.append('year', '2026'); doc2.append('published_at', '2026-04-20');
  doc2.append('file_upload', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'nq-tu-2026.pdf');
  ok((await req('/admin/documents', { method: 'POST', body: doc2 })).status === 302, 'Tải tài liệu công ty Than Uyên');
  html = await (await req('/vi/co-dong?company=tu')).text();
  const docUrlTu = (html.match(/\/uploads\/docs\/[^"]+/) || [])[0];
  ok(html.includes('Nghị quyết ĐHĐCĐ Than Uyên 2026') && !html.includes('Báo cáo tài chính 2025'), 'Mỗi công ty chỉ hiện tài liệu của mình');

  // --- Nhập danh sách cổ đông (dán từ Excel: Họ tên | CCCD) ---
  html = await (await req('/admin/shareholders/import')).text();
  csrf = csrfFrom(html);
  r = await req('/admin/shareholders/import', form({ company: 'tu', list: 'Họ và tên\tSố CCCD\nNguyễn Văn An\t001085012345\nNguyễn Văn An\t035190001234\nLê Thị Cúc\t12345\n' }));
  html = await r.text();
  ok(r.status === 200 && html.includes('>2</span> tài khoản cổ đông mới') && html.includes('Số CCCD/CMND phải gồm'), 'Nhập danh sách: tạo 2 cổ đông trùng tên, báo dòng sai CCCD');
  ok(!html.includes('001085012345'), 'Không hiển thị lại số CCCD sau khi nhập');
  r = await req('/admin/shareholders/import', form({ company: 'mk', list: 'Nguyễn Văn An\t001085012345' }));
  ok((await r.text()).includes('>1</span> cổ đông đã có tài khoản'), 'Cổ đông nhiều công ty: thêm quyền, không tạo trùng tài khoản');
  ok((await (await req('/admin/users?role=shareholder&company=tu')).text()).includes('Than Uyên'), 'Danh sách tài khoản lọc theo công ty');
  r = await req('/admin/users/1/delete', form({}));
  ok(r.status === 302 && (await (await req('/admin/users')).text()).includes('Không thể xoá tài khoản đang đăng nhập'), 'Không cho xoá chính mình');
  await req('/admin/logout', form({}));
  ok((await (await req('/vi')).text()).includes('/admin/login'), 'Website hiện nút Đăng nhập khi chưa đăng nhập');
  // --- Khách chưa đăng nhập không xem được mục Cổ đông ---
  html = await (await req('/vi/co-dong')).text();
  ok(!html.includes('Báo cáo tài chính 2025') && html.includes('/admin/login?next=%2Fvi%2Fco-dong'), 'Khách: mục Cổ đông bị khoá, có nút đăng nhập');
  ok(!(await (await req('/en/investors')).text()).includes('Báo cáo tài chính 2025'), 'Khách: trang Investors (EN) bị khoá');
  ok(!(await (await req('/vi')).text()).includes('Báo cáo tài chính 2025'), 'Khách: trang chủ không lộ tên tài liệu cổ đông');
  r = await req(docUrl);
  ok(r.status === 302 && r.headers.get('location').startsWith('/admin/login'), 'Khách: không tải được tệp tài liệu (chuyển đăng nhập)');
  ok((await req('/vi/co-dong?company=tu')).status === 200 && !(await (await req('/vi/co-dong?company=tu')).text()).includes('Nghị quyết'), 'Khách: mục Cổ đông Than Uyên bị khoá');
  html = await (await req('/admin/login')).text();
  csrf = csrfFrom(html);
  r = await req('/admin/login', form({ username: 'bientap', password: 'editor-password-1', next: '/admin' }));
  ok(r.status === 302 && r.headers.get('location') === '/admin/posts', 'Biên tập viên đăng nhập → Tin tức');
  ok((await req('/admin/posts')).status === 200, 'Biên tập viên vào được Tin tức');
  ok((await req('/admin/posts/new')).status === 200, 'Biên tập viên tạo được bài viết');
  html = await (await req('/vi')).text();
  ok(!html.includes('/js/image-editor.js'), 'Biên tập viên không có công cụ căn chỉnh ảnh');
  r = await req('/admin/image-framing', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ slot: 'gallery', image: '/media/plant/plant-03', x: 1, y: 1, zoom: 1 }) });
  ok(r.status === 302 && !(await (await req('/image-framing.css')).text()).includes('plant-03'), 'Biên tập viên không lưu được căn chỉnh');
  for (const p of ['/admin', '/admin/messages', '/admin/documents', '/admin/settings', '/admin/users', '/admin/messages/2/attachment']) {
    const res = await req(p);
    ok(res.status === 302 && res.headers.get('location') === '/admin/posts', `Biên tập viên bị chặn ${p}`);
  }
  r = await req('/vi/co-dong');
  ok(r.status === 403 && !(await r.text()).includes('Báo cáo tài chính 2025'), 'Biên tập viên không xem được mục Cổ đông');
  ok((await req(docUrl)).status === 403, 'Biên tập viên không tải được tệp tài liệu');

  // --- Tài khoản Cổ đông / Lãnh đạo: chỉ xem mục Cổ đông ---
  for (const [username, password, label] of [['codong', 'holder-password-1', 'Cổ đông'], ['lanhdao', 'leader-password-1', 'Lãnh đạo']]) {
    csrf = csrfFrom(await (await req('/admin/account')).text()); // mã chống giả mạo của phiên hiện tại
    r = await req('/admin/logout', form({}));
    ok(r.status === 302, `Đăng xuất trước khi thử ${label}`);
    html = await (await req('/admin/login?next=%2Fvi%2Fco-dong')).text();
    csrf = csrfFrom(html);
    r = await req('/admin/login', form({ username, password, next: '/vi/co-dong' }));
    ok(r.status === 302 && r.headers.get('location') === '/vi/co-dong', `${label} đăng nhập → mục Cổ đông`);
    ok((await (await req('/vi/co-dong')).text()).includes('Báo cáo tài chính 2025'), `${label} xem được tài liệu`);
    ok((await req(docUrl)).status === 200, `${label} tải được tệp tài liệu`);
    for (const p of ['/admin', '/admin/posts', '/admin/documents', '/admin/users']) {
      const res = await req(p);
      ok(res.status === 302 && res.headers.get('location') === '/vi/co-dong', `${label} không vào được ${p}`);
    }
    ok((await req('/admin/account')).status === 200, `${label} đổi được mật khẩu`);
    if (username === 'codong') {
      ok((await req('/vi/co-dong?company=tu')).status === 403, 'Cổ đông Mường Kim không mở được mục Than Uyên');
      ok((await req(docUrlTu)).status === 403, 'Cổ đông Mường Kim không tải được tài liệu Than Uyên');
    } else {
      ok((await (await req('/vi/co-dong?company=tu')).text()).includes('Nghị quyết ĐHĐCĐ Than Uyên 2026'), 'Lãnh đạo xem được cả công ty Than Uyên');
    }
  }

  // --- Cổ đông nhập từ danh sách: đăng nhập bằng Họ tên + số CCCD ---
  const loginHolder = async (name, pw) => {
    csrf = csrfFrom(await (await req('/admin/account')).text());
    await req('/admin/logout', form({}));
    csrf = csrfFrom(await (await req('/admin/login?next=%2Fvi%2Fco-dong')).text());
    return req('/admin/login', form({ username: name, password: pw, next: '/vi/co-dong' }));
  };
  r = await loginHolder('nguyen van an', '035190001234');
  ok(r.status === 302 && r.headers.get('location') === '/vi/co-dong', 'Đăng nhập bằng họ tên không dấu + CCCD');
  html = await (await req('/vi/co-dong')).text();
  ok(html.includes('Nghị quyết ĐHĐCĐ Than Uyên 2026') && html.includes('mật khẩu ban đầu'), 'Cổ đông Than Uyên xem được tài liệu, được nhắc đổi mật khẩu');
  ok(!html.includes('?company=mk') && (await req('/vi/co-dong?company=mk')).status === 403, 'Người trùng tên khác CCCD không xem được Mường Kim');
  r = await loginHolder('NGUYỄN VĂN AN', '001 085 012 345');
  ok(r.status === 302, 'Đăng nhập họ tên viết hoa + CCCD có dấu cách');
  html = await (await req('/vi/co-dong?company=mk')).text();
  ok(html.includes('Báo cáo tài chính 2025') && html.includes('?company=tu'), 'Cổ đông 2 công ty xem được cả Mường Kim và Than Uyên');
  ok(!html.includes('class="ir-account"') && html.includes('header-logout') && !html.includes('href="/admin" rel="nofollow"'), 'Cổ đông thấy nút đăng xuất ở đầu trang, không thấy nút Quản trị');
  r = await req('/admin/logout', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrfFrom(html), next: '/vi/co-dong?company=mk' }) });
  ok(r.status === 302 && r.headers.get('location') === '/vi/co-dong?company=mk', 'Đăng xuất từ website quay lại đúng trang');
  html = await (await req('/vi/co-dong')).text();
  ok(html.includes('ir-lock') && !html.includes('header-logout'), 'Sau đăng xuất mục Cổ đông bị khoá lại');
  r = await loginHolder('Nguyễn Văn An', '035190001234');
  html = await (await req('/vi/co-dong')).text();
  r = await req('/admin/logout', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrfFrom(html), next: '//evil.example/x' }) });
  ok(r.headers.get('location') === '/admin/login', 'Không chuyển hướng ra trang ngoài khi đăng xuất');
  r = await loginHolder('Nguyễn Văn An', '999999999999');
  ok(r.status === 401, 'Sai số CCCD thì không đăng nhập được');

  server.close();
  require('../src/db').db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows có thể còn khoá tệp WAL */ }
  console.log(failures ? `\n${failures} kiểm tra THẤT BẠI` : '\nTất cả kiểm tra đều đạt');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
