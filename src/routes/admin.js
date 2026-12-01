const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { db, getSettings, saveSettings } = require('../db');
const { csrfToken, requireCsrf, requireAdmin } = require('../lib/security');
const { ROLES, VIEWER_ROLES, COMPANIES, COMPANY_CODES, nameKey, isIrPath } = require('../lib/access');
const { dirs, docUpload, imageUpload, saveImage, removeFile } = require('../lib/uploads');
const h = require('../lib/helpers');
const mailer = require('../lib/mailer');
const framing = require('../lib/framing');
const { translator, url } = require('../i18n');

const router = express.Router();
const tvi = translator('vi');
const NEWS_CATEGORIES = ['company', 'operation', 'safety', 'community', 'industry'];
const IR_CATEGORIES = ['disclosure', 'financial', 'annual', 'agm', 'governance'];
const STATUS = [['published', 'Đăng công khai'], ['draft', 'Nháp (ẩn)']];
const fmtNum = (v) => (v == null || v === '' ? '—' : new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(v));
const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);

router.use((req, res, next) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');
  res.locals.csrf = csrfToken(req);
  res.locals.h = h;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.unread = req.session.userId ? db.prepare('SELECT COUNT(*) n FROM messages WHERE is_read = 0').get().n : 0;
  res.locals.path = req.path;
  next();
});

const flash = (req, type, text) => { req.session.flash = { type, text }; };

// ================= Đăng nhập =================
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });

router.get('/login', (req, res) => {
  if (req.session.userId) return res.redirect(isIrPath(req.query.next) ? req.query.next : '/admin');
  res.render('admin/login', { error: null, next: req.query.next || '/admin' });
});

router.post('/login', loginLimiter, requireCsrf, (req, res) => {
  const input = String(req.body.username || '').trim();
  const pw = String(req.body.password || '');
  let user = db.prepare('SELECT * FROM users WHERE username = ?').get(input.toLowerCase());
  let ok = Boolean(user && bcrypt.compareSync(pw, user.password_hash));
  if (!ok) {
    // Cổ đông: đăng nhập bằng Họ tên (có/không dấu) + số CCCD; trùng tên thì phân biệt bằng số CCCD
    const key = nameKey(input);
    const digits = pw.replace(/\D/g, '');
    const candidates = key ? db.prepare("SELECT * FROM users WHERE name_key = ? AND role = 'shareholder' LIMIT 20").all(key) : [];
    for (const c of candidates) {
      if (bcrypt.compareSync(pw, c.password_hash) || (digits && digits !== pw && bcrypt.compareSync(digits, c.password_hash))) { user = c; ok = true; break; }
    }
  }
  const wanted = String(req.body.next || '');
  const next = /^\/admin(\/|$)/.test(wanted) || isIrPath(wanted) ? wanted : '/admin';
  if (!ok) {
    res.status(401);
    return res.render('admin/login', { error: 'Tên đăng nhập hoặc mật khẩu không đúng.', next });
  }
  req.session.userId = user.id;
  req.session.username = user.username;
  req.session.csrf = null; // đổi token sau khi đăng nhập
  db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
  if (user.role === 'admin') return res.redirect(next);
  if (VIEWER_ROLES.includes(user.role)) return res.redirect(isIrPath(next) ? next : '/vi/co-dong');
  res.redirect(isIrPath(next) ? next : '/admin/posts');
});

router.post('/logout', requireCsrf, (req, res) => {
  req.session = null;
  // Đăng xuất từ website: về lại trang đang xem (chỉ nhận đường dẫn nội bộ /vi, /en) để đăng nhập tài khoản khác
  const back = String(req.body.next || '');
  res.redirect(/^\/(vi|en)(\/[\w\-/]*)?(\?[\w=&-]*)?$/.test(back) ? back : '/admin/login');
});

router.use(requireAdmin);

// ================= Phân quyền =================
// Vai trò: xem src/lib/access.js (Lãnh đạo, Cổ đông chỉ được xem mục Cổ đông và đổi mật khẩu)
// Biên tập viên chỉ được quản lý tin tức (và đổi mật khẩu của mình)
const EDITOR_PATHS = [/^\/posts(\/|$)/, /^\/upload-image$/, /^\/account$/];

router.use((req, res, next) => {
  const user = db.prepare('SELECT id, username, display_name, role FROM users WHERE id = ?').get(req.session.userId);
  if (!user) { // tài khoản đã bị xoá
    req.session = null;
    return res.redirect('/admin/login');
  }
  req.user = user;
  res.locals.me = user;
  res.locals.ROLES = ROLES;
  if (user.role === 'admin') return next();
  if (VIEWER_ROLES.includes(user.role)) {
    if (req.path === '/account') return next();
    return res.redirect('/vi/co-dong');
  }
  if (EDITOR_PATHS.some((r) => r.test(req.path))) return next();
  if (req.path !== '/') flash(req, 'error', 'Tài khoản Biên tập viên không có quyền truy cập mục này.');
  res.redirect('/admin/posts');
});

// ================= Tổng quan =================
router.get('/', (req, res) => {
  const count = (sql) => db.prepare(sql).get().n;
  res.render('admin/dashboard', {
    stats: {
      posts: count("SELECT COUNT(*) n FROM posts WHERE status='published'"),
      docs: count('SELECT COUNT(*) n FROM documents'),
      jobs: count("SELECT COUNT(*) n FROM jobs WHERE status='published'"),
      messages: count('SELECT COUNT(*) n FROM messages'),
    },
    recent: db.prepare('SELECT * FROM messages ORDER BY created_at DESC LIMIT 6').all(),
    mailEnabled: mailer.enabled(),
  });
});

// ================= Tài nguyên dạng bảng (bài viết, tuyển dụng, tài liệu) =================
const RESOURCES = {
  posts: {
    table: 'posts', label: 'Tin tức', singular: 'bài viết', order: 'published_at DESC, id DESC',
    upload: imageUpload.single('cover_file'),
    columns: [['title_vi', 'Tiêu đề'], ['category', 'Chuyên mục', (v) => tvi('news.categories.' + v)], ['status', 'Trạng thái'], ['published_at', 'Ngày đăng']],
    publicUrl: (row) => url('vi', 'news', row.slug),
    fields: [
      { name: 'title', label: 'Tiêu đề', type: 'text', i18n: true, required: true },
      { name: 'slug', label: 'Đường dẫn (slug)', type: 'text', help: 'Để trống để tự tạo từ tiêu đề tiếng Việt.' },
      { name: 'category', label: 'Chuyên mục', type: 'select', options: NEWS_CATEGORIES.map((c) => [c, tvi('news.categories.' + c)]) },
      { name: 'status', label: 'Trạng thái', type: 'select', options: STATUS },
      { name: 'published_at', label: 'Ngày đăng', type: 'date', required: true },
      { name: 'cover', label: 'Ảnh đại diện', type: 'image', help: 'JPG/PNG/WebP, tối đa 15 MB. Tự động nén và tạo nhiều kích thước.' },
      { name: 'video', label: 'Video chính (không bắt buộc)', type: 'text', help: 'Đường dẫn tệp MP4 đã chép vào thư mục uploads/videos trên máy chủ, ví dụ /uploads/videos/ky-niem-10-nam.mp4. Video hiện ở đầu bài thay cho ảnh đại diện; ảnh đại diện dùng làm ảnh chờ của video. Để trống nếu không có.' },
      { name: 'excerpt', label: 'Tóm tắt', type: 'textarea', i18n: true },
      { name: 'body', label: 'Nội dung', type: 'markdown', i18n: true },
    ],
  },
  jobs: {
    table: 'jobs', label: 'Tuyển dụng', singular: 'vị trí', order: 'created_at DESC',
    upload: multer().none(),
    columns: [['title_vi', 'Vị trí'], ['quantity', 'Số lượng'], ['deadline', 'Hạn nộp'], ['status', 'Trạng thái']],
    publicUrl: (row) => url('vi', 'careers', row.slug),
    fields: [
      { name: 'title', label: 'Tên vị trí', type: 'text', i18n: true, required: true },
      { name: 'slug', label: 'Đường dẫn (slug)', type: 'text', help: 'Để trống để tự tạo.' },
      { name: 'status', label: 'Trạng thái', type: 'select', options: STATUS },
      { name: 'location', label: 'Nơi làm việc', type: 'text', i18n: true },
      { name: 'quantity', label: 'Số lượng', type: 'number' },
      { name: 'deadline', label: 'Hạn nộp hồ sơ', type: 'date', help: 'Để trống nếu tuyển đến khi đủ.' },
      { name: 'summary', label: 'Mô tả ngắn', type: 'textarea', i18n: true },
      { name: 'body', label: 'Chi tiết công việc', type: 'markdown', i18n: true },
    ],
  },
  production: {
    table: 'production', label: 'Số liệu sản xuất', singular: 'dòng số liệu', order: 'year DESC, sort, id',
    upload: multer().none(),
    columns: [
      ['plant_vi', 'Nhà máy'], ['year', 'Năm'],
      ['output_actual', 'SL thực hiện (kWh)', (v) => fmtNum(v)], ['output_plan', 'SL kế hoạch (kWh)', (v) => fmtNum(v)],
      ['revenue_actual', 'DT thực hiện (tr.đ)', (v) => fmtNum(v)], ['revenue_plan', 'DT kế hoạch (tr.đ)', (v) => fmtNum(v)],
    ],
    publicUrl: () => '/vi',
    fields: [
      { name: 'year', label: 'Năm', type: 'number', required: true },
      { name: 'plant', label: 'Tên nhà máy', type: 'text', i18n: true, required: true },
      { name: 'sort', label: 'Thứ tự hiển thị', type: 'number', help: 'Số nhỏ hiện trước.' },
      { name: 'output_plan', label: 'Sản lượng kế hoạch (kWh)', type: 'number', help: 'Chỉ nhập số, ví dụ 46649100.' },
      { name: 'output_actual', label: 'Sản lượng thực hiện (kWh)', type: 'number', help: 'Để trống nếu năm chưa kết thúc / chưa có số liệu.' },
      { name: 'revenue_plan', label: 'Doanh thu kế hoạch (triệu đồng)', type: 'number', help: 'Ví dụ 68669.69 (dùng dấu chấm cho phần thập phân).' },
      { name: 'revenue_actual', label: 'Doanh thu thực hiện (triệu đồng)', type: 'number', help: 'Để trống nếu chưa có số liệu.' },
    ],
  },
  documents: {
    table: 'documents', label: 'Tài liệu cổ đông', singular: 'tài liệu', order: 'published_at DESC, id DESC',
    upload: docUpload.single('file_upload'),
    columns: [['title_vi', 'Tài liệu'], ['company', 'Công ty', (v) => (COMPANIES.find((c) => c.code === v) || {}).short_vi || v], ['category', 'Danh mục', (v) => tvi('ir.categories.' + v)], ['year', 'Năm'], ['published_at', 'Ngày công bố']],
    publicUrl: (row) => '/uploads/docs/' + row.file,
    fields: [
      { name: 'company', label: 'Thuộc công ty', type: 'select', options: COMPANIES.map((c) => [c.code, c.vi]), help: 'Chỉ cổ đông của công ty này (và Quản trị viên, Lãnh đạo) xem được tài liệu.' },
      { name: 'title', label: 'Tên tài liệu', type: 'text', i18n: true, required: true },
      { name: 'category', label: 'Danh mục', type: 'select', options: IR_CATEGORIES.map((c) => [c, tvi('ir.categories.' + c)]) },
      { name: 'year', label: 'Năm', type: 'number', required: true },
      { name: 'published_at', label: 'Ngày công bố', type: 'date', required: true },
      { name: 'file', label: 'Tệp tài liệu', type: 'file', help: 'PDF, DOC(X), XLS(X), ZIP — tối đa 50 MB.' },
    ],
  },
};

function columnsOf(res) {
  return res.fields.flatMap((f) => (f.i18n ? [`${f.name}_vi`, `${f.name}_en`] : f.type === 'image' || f.type === 'file' ? [] : [f.name]));
}

function uniqueSlug(table, base, id) {
  let slug = base, i = 2;
  while (db.prepare(`SELECT id FROM ${table} WHERE slug = ? AND id != ?`).get(slug, id || 0)) slug = `${base}-${i++}`;
  return slug;
}

for (const [key, R] of Object.entries(RESOURCES)) {
  const base = `/admin/${key}`;

  router.get(`/${key}`, (req, res) => {
    const rows = db.prepare(`SELECT * FROM ${R.table} ORDER BY ${R.order}`).all();
    res.render('admin/list', { R, key, base, rows });
  });

  router.get(`/${key}/new`, (req, res) => {
    const row = { status: 'published', published_at: today(), year: new Date().getFullYear(), quantity: 1, category: R.fields.find((f) => f.name === 'category')?.options[0][0] };
    res.render('admin/form', { R, key, base, row, errors: {}, isNew: true });
  });

  router.get(`/${key}/:id/edit`, (req, res, next) => {
    const row = db.prepare(`SELECT * FROM ${R.table} WHERE id = ?`).get(req.params.id);
    if (!row) return next();
    res.render('admin/form', { R, key, base, row, errors: {}, isNew: false });
  });

  const save = async (req, res, next) => {
    const id = req.params.id ? Number(req.params.id) : null;
    const existing = id ? db.prepare(`SELECT * FROM ${R.table} WHERE id = ?`).get(id) : null;
    if (id && !existing) return next();
    const row = { ...(existing || {}) };
    for (const col of columnsOf(R)) row[col] = String(req.body[col] ?? '').trim();
    // Ô số để trống -> NULL (chưa có số liệu); chấp nhận cả dấu phẩy thập phân
    for (const f of R.fields) {
      if (f.type !== 'number' || ['year', 'quantity'].includes(f.name)) continue;
      const v = row[f.name].replace(/\s/g, '').replace(',', '.');
      row[f.name] = v === '' || Number.isNaN(Number(v)) ? null : Number(v);
    }
    const errors = {};
    for (const f of R.fields) {
      const col = f.i18n ? `${f.name}_vi` : f.name;
      if (f.required && !row[col]) errors[col] = 'Bắt buộc nhập.';
    }
    // Video chính: chỉ nhận tệp MP4 có thật trong uploads/videos
    if (row.video) {
      const okName = /^\/uploads\/videos\/[\w.-]+\.mp4$/i.test(row.video);
      if (!okName) errors.video = 'Đường dẫn phải có dạng /uploads/videos/ten-tep.mp4';
      else if (!fs.existsSync(path.join(dirs.images, '..', 'videos', path.basename(row.video)))) errors.video = 'Không tìm thấy tệp này trong thư mục uploads/videos trên máy chủ.';
    }
    if ('slug' in row) row.slug = uniqueSlug(R.table, h.slugify(row.slug || row.title_vi), id);
    if ('quantity' in row) row.quantity = Math.max(1, Number.parseInt(row.quantity, 10) || 1);
    if ('year' in row) row.year = Number.parseInt(row.year, 10) || new Date().getFullYear();
    // Ô chọn: chỉ nhận giá trị có trong danh sách (mặc định lấy lựa chọn đầu tiên)
    for (const f of R.fields) if (f.type === 'select' && !f.options.some(([v]) => v === row[f.name])) row[f.name] = f.options[0][0];

    // Tệp đính kèm
    if (R.fields.some((f) => f.type === 'image')) {
      if (req.file) row.cover = await saveImage(req.file.buffer, req.file.originalname);
      else if (req.body.cover_remove === '1') row.cover = '';
      else row.cover = existing ? existing.cover : '';
    }
    if (R.fields.some((f) => f.type === 'file')) {
      if (req.file) {
        if (existing) removeFile(dirs.docs, existing.file);
        row.file = req.file.filename;
        row.file_size = req.file.size;
      } else if (!existing) {
        errors.file = 'Vui lòng chọn tệp tài liệu.';
      }
    }

    if (Object.keys(errors).length) {
      if (req.file && req.file.filename) removeFile(dirs.docs, req.file.filename);
      res.status(422);
      return res.render('admin/form', { R, key, base, row, errors, isNew: !id });
    }

    const cols = Object.keys(row).filter((c) => !['id', 'created_at', 'updated_at'].includes(c));
    if (R.table !== 'documents') row.updated_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
    try {
      if (id) {
        const set = [...cols, ...(R.table !== 'documents' ? ['updated_at'] : [])];
        db.prepare(`UPDATE ${R.table} SET ${set.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...set.map((c) => row[c]), id);
      } else {
        db.prepare(`INSERT INTO ${R.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
      }
    } catch (e) {
      return next(e);
    }
    flash(req, 'success', `Đã lưu ${R.singular}.`);
    res.redirect(base);
  };

  router.post(`/${key}`, R.upload, requireCsrf, (req, res, next) => save(req, res, next).catch(next));
  router.post(`/${key}/:id`, R.upload, requireCsrf, (req, res, next) => save(req, res, next).catch(next));

  router.post(`/${key}/:id/delete`, requireCsrf, (req, res) => {
    const row = db.prepare(`SELECT * FROM ${R.table} WHERE id = ?`).get(req.params.id);
    if (row) {
      db.prepare(`DELETE FROM ${R.table} WHERE id = ?`).run(row.id);
      if (row.file) removeFile(dirs.docs, row.file);
      flash(req, 'success', `Đã xoá ${R.singular}.`);
    }
    res.redirect(base);
  });
}

// Tải ảnh chèn vào nội dung (gọi từ trình soạn thảo)
router.post('/upload-image', imageUpload.single('image'), requireCsrf, async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Tệp ảnh không hợp lệ.' });
    const base = await saveImage(req.file.buffer, req.file.originalname);
    res.json({ url: `${base}-1280.webp` });
  } catch (e) { next(e); }
});

// Căn chỉnh ảnh trên trang (vị trí & độ phóng theo từng loại khung)
router.post('/image-framing', express.json({ limit: '4kb' }), requireCsrf, (req, res) => {
  const data = framing.parse(req.body || {});
  if (!data) return res.status(400).json({ error: 'Dữ liệu không hợp lệ.' });
  if (data.reset) framing.reset(data); else framing.save(data);
  res.json({ ok: true });
});

// ================= Tin nhắn & hồ sơ =================
router.get('/messages', (req, res) => {
  const kind = ['contact', 'application'].includes(req.query.kind) ? req.query.kind : '';
  const rows = db.prepare(`SELECT m.*, j.title_vi AS job_title FROM messages m LEFT JOIN jobs j ON j.id = m.job_id
    WHERE (? = '' OR m.kind = ?) ORDER BY m.created_at DESC`).all(kind, kind);
  res.render('admin/messages', { rows, kind });
});

router.get('/messages/:id', (req, res, next) => {
  const m = db.prepare(`SELECT m.*, j.title_vi AS job_title FROM messages m LEFT JOIN jobs j ON j.id = m.job_id WHERE m.id = ?`).get(req.params.id);
  if (!m) return next();
  if (!m.is_read) db.prepare('UPDATE messages SET is_read = 1 WHERE id = ?').run(m.id);
  res.render('admin/message', { m });
});

router.get('/messages/:id/attachment', (req, res, next) => {
  const m = db.prepare('SELECT attachment, name FROM messages WHERE id = ?').get(req.params.id);
  if (!m || !m.attachment) return next();
  const file = path.join(dirs.cv, path.basename(m.attachment));
  if (!fs.existsSync(file)) return next();
  res.download(file, `CV-${h.slugify(m.name)}${path.extname(file)}`);
});

router.post('/messages/:id/delete', requireCsrf, (req, res) => {
  const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.id);
  if (m) {
    db.prepare('DELETE FROM messages WHERE id = ?').run(m.id);
    removeFile(dirs.cv, m.attachment);
    flash(req, 'success', 'Đã xoá tin nhắn.');
  }
  res.redirect('/admin/messages');
});

// ================= Cấu hình =================
const SETTING_GROUPS = [
  ['Thông tin doanh nghiệp', [
    ['company_name_vi', 'Tên công ty (Tiếng Việt)'], ['company_name_en', 'Tên công ty (English)'], ['short_name', 'Tên ngắn'],
    ['tax_code', 'Mã số thuế'], ['director', 'Giám đốc / Người đại diện'],
    ['address_vi', 'Địa chỉ (Tiếng Việt)'], ['address_en', 'Địa chỉ (English)'],
    ['phone', 'Điện thoại'], ['email', 'Email'], ['map_query', 'Vị trí trên bản đồ (mã Plus Code hoặc địa chỉ, vd VVGR+GQ4, QL32, Khao Mang, Lào Cai)'], ['map_url', 'Đường dẫn Google Maps (nút "Mở Google Maps")'], ['facebook_url', 'Facebook (URL)'],
  ]],
  ['Thông số nhà máy', [
    ['capacity_mw', 'Tổng công suất (MW) — dùng dấu chấm thập phân, vd 13.5'], ['units', 'Số tổ máy'],
    ['turbine_vi', 'Loại tua-bin (Tiếng Việt)'], ['turbine_en', 'Loại tua-bin (English)'],
    ['annual_output_kwh', 'Sản lượng bình quân năm (kWh) — chỉ nhập số, vd 46649100'],
    ['year_founded', 'Năm thành lập'], ['year_operation', 'Năm vận hành phát điện'],
    ['river_vi', 'Nguồn nước (Tiếng Việt)'], ['river_en', 'Nguồn nước (English)'],
    ['dam_vi', 'Kết cấu đập (Tiếng Việt)'], ['dam_en', 'Kết cấu đập (English)'],
    ['buyer_vi', 'Đơn vị mua điện (Tiếng Việt)'], ['buyer_en', 'Đơn vị mua điện (English)'],
  ]],
  ...[['tu', 'Than Uyên'], ['pl', 'Phiêng Lúc'], ['nk', 'Nậm Kim']].map(([c, name]) => [`Công ty cổ phần Thủy điện ${name} (Trang chủ + trang Liên hệ)`, [
    [`co_${c}_intro_vi`, 'Giới thiệu ngắn trên Trang chủ (Tiếng Việt)', 'textarea'], [`co_${c}_intro_en`, 'Giới thiệu ngắn trên Trang chủ (Tiếng Anh)', 'textarea'],
    [`co_${c}_plant`, 'Liên kết trang nhà máy (muong-kim-2, phieng-luc, ho-bon-2 — để trống nếu không có)'],
    [`co_${c}_address`, 'Địa chỉ'], [`co_${c}_phone`, 'Điện thoại'], [`co_${c}_email`, 'Email'], [`co_${c}_tax`, 'Mã số thuế'],
  ]]),
  ['Mục biểu đồ trên trang chủ', [
    ['prod_title_vi', 'Tiêu đề (Tiếng Việt)'], ['prod_title_en', 'Tiêu đề (English)'],
    ['prod_lead_vi', 'Đoạn giới thiệu (Tiếng Việt)', 'textarea'], ['prod_lead_en', 'Đoạn giới thiệu (English)', 'textarea'],
  ]],
  ['Dải chữ chạy dưới ảnh trang chủ', [
    ['ticker_vi', 'Nội dung (Tiếng Việt) — mỗi dòng một mục', 'textarea'], ['ticker_en', 'Nội dung (English) — mỗi dòng một mục', 'textarea'],
  ]],
];

router.get('/settings', (req, res) => res.render('admin/settings', { groups: SETTING_GROUPS, s: getSettings() }));

router.post('/settings', requireCsrf, (req, res) => {
  const values = {};
  for (const [, fields] of SETTING_GROUPS) for (const [k] of fields) values[k] = String(req.body[k] ?? '').trim();
  values.capacity_mw = values.capacity_mw.replace(',', '.');
  values.annual_output_kwh = values.annual_output_kwh.replace(/[^\d]/g, '');
  // Chỉ nhận đường dẫn Google Maps
  if (values.map_url && !/^https:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|(www\.)?google\.[a-z.]+\/maps)\b/i.test(values.map_url)) values.map_url = '';
  saveSettings(values);
  flash(req, 'success', 'Đã lưu cấu hình.');
  res.redirect('/admin/settings');
});

// ================= Tài khoản người dùng (chỉ Quản trị viên) =================
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;
const adminCount = () => db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'admin'").get().n;

const linksOf = (id) => db.prepare('SELECT company FROM user_companies WHERE user_id = ?').all(id).map((r) => r.company);
const setLinks = (id, codes) => {
  db.prepare('DELETE FROM user_companies WHERE user_id = ?').run(id);
  const ins = db.prepare('INSERT OR IGNORE INTO user_companies (user_id, company) VALUES (?, ?)');
  codes.forEach((c) => ins.run(id, c));
};
const pickCompanies = (v) => [].concat(v || []).map(String).filter((c) => COMPANY_CODES.includes(c));

router.get('/users', (req, res) => {
  const role = ROLES[req.query.role] ? req.query.role : '';
  const company = COMPANY_CODES.includes(req.query.company) ? req.query.company : '';
  let rows = db.prepare('SELECT id, username, display_name, role, last_login_at, initial_pw, created_at FROM users ORDER BY role, display_name, username').all();
  rows = rows.map((u) => ({ ...u, companies: linksOf(u.id) }))
    .filter((u) => (!role || u.role === role) && (!company || u.companies.includes(company)));
  const counts = Object.fromEntries(Object.keys(ROLES).map((r) => [r, db.prepare('SELECT COUNT(*) n FROM users WHERE role = ?').get(r).n]));
  res.render('admin/users', { rows, role, company, counts, COMPANIES });
});

router.get('/users/new', (req, res) => {
  res.render('admin/user-form', { u: { role: 'editor', companies: [] }, errors: {}, isNew: true, COMPANIES });
});

router.get('/users/:id/edit', (req, res, next) => {
  const u = db.prepare('SELECT id, username, display_name, role FROM users WHERE id = ?').get(req.params.id);
  if (!u) return next();
  u.companies = linksOf(u.id);
  res.render('admin/user-form', { u, errors: {}, isNew: false, COMPANIES });
});

function saveUser(req, res, next) {
  const id = req.params.id ? Number(req.params.id) : null;
  const existing = id ? db.prepare('SELECT * FROM users WHERE id = ?').get(id) : null;
  if (id && !existing) return next();
  const isSelf = existing && existing.id === req.user.id;
  const u = {
    id,
    username: existing ? existing.username : String(req.body.username || '').trim().toLowerCase(),
    display_name: String(req.body.display_name || '').trim().slice(0, 80),
    role: isSelf ? existing.role : (ROLES[req.body.role] ? req.body.role : 'editor'),
    companies: pickCompanies(req.body.companies),
  };
  const password = String(req.body.password || '');
  const errors = {};
  if (!existing) {
    if (!USERNAME_RE.test(u.username)) errors.username = 'Tên đăng nhập 3–32 ký tự, chỉ gồm chữ thường không dấu, số, dấu chấm, gạch dưới, gạch ngang.';
    else if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(u.username)) errors.username = 'Tên đăng nhập đã tồn tại.';
  }
  if (!existing || password) {
    if (password.length < 10) errors.password = 'Mật khẩu cần ít nhất 10 ký tự.';
    else if (password !== String(req.body.confirm || '')) errors.confirm = 'Xác nhận mật khẩu không khớp.';
  }
  if (existing && existing.role === 'admin' && u.role !== 'admin' && adminCount() <= 1) {
    errors.role = 'Cần giữ ít nhất một Quản trị viên.';
  }
  if (Object.keys(errors).length) {
    res.status(422);
    return res.render('admin/user-form', { u, errors, isNew: !existing, COMPANIES });
  }
  const key = nameKey(u.display_name || u.username);
  let uid = id;
  if (existing) {
    db.prepare('UPDATE users SET display_name = ?, role = ?, name_key = ? WHERE id = ?').run(u.display_name, u.role, key, id);
    if (password) db.prepare('UPDATE users SET password_hash = ?, initial_pw = 0 WHERE id = ?').run(bcrypt.hashSync(password, 12), id);
  } else {
    uid = Number(db.prepare('INSERT INTO users (username, password_hash, role, display_name, name_key) VALUES (?, ?, ?, ?, ?)')
      .run(u.username, bcrypt.hashSync(password, 12), u.role, u.display_name, key).lastInsertRowid);
  }
  // Công ty của cổ đông (vai trò khác không cần)
  setLinks(uid, u.role === 'shareholder' ? u.companies : []);
  flash(req, 'success', existing ? `Đã cập nhật tài khoản ${u.username}.` : `Đã tạo tài khoản ${u.username}.`);
  res.redirect('/admin/users');
}

router.post('/users', requireCsrf, saveUser);
router.post('/users/:id', requireCsrf, saveUser);

router.post('/users/:id/delete', requireCsrf, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.redirect('/admin/users');
  if (u.id === req.user.id) flash(req, 'error', 'Không thể xoá tài khoản đang đăng nhập.');
  else if (u.role === 'admin' && adminCount() <= 1) flash(req, 'error', 'Cần giữ ít nhất một Quản trị viên.');
  else {
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    flash(req, 'success', `Đã xoá tài khoản ${u.username}.`);
  }
  res.redirect('/admin/users');
});

// ================= Báo cáo SXKD ngày của 4 nhà máy (hiện trên trang chủ) =================
const daily = require('../lib/daily');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const numOrNull = (v) => {
  const x = String(v ?? '').replace(/\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.');
  return x === '' || Number.isNaN(Number(x)) ? null : Number(x);
};

router.get('/daily', (req, res) => {
  const date = DATE_RE.test(req.query.date || '') ? req.query.date : today();
  const year = Number(date.slice(0, 4));
  res.render('admin/daily', {
    date, year, PLANTS: daily.PLANTS, FIELDS: daily.FIELDS, fmtNum,
    day: Object.fromEntries(daily.q.day.all(date).map((r) => [r.plant, r])),
    plan: Object.fromEntries(daily.q.plans.all(year).map((r) => [r.plant, r])),
    dates: daily.q.dates.all(15),
    rep: daily.report(date),
  });
});

router.post('/daily', requireCsrf, (req, res) => {
  const date = String(req.body.date || '');
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) {
    flash(req, 'error', 'Ngày báo cáo không hợp lệ.');
    return res.redirect('/admin/daily');
  }
  const year = Number(date.slice(0, 4));
  for (const p of daily.PLANTS) {
    const v = daily.FIELDS.map(([f]) => numOrNull(req.body[`${p.id}_${f}`]));
    if (v.every((x) => x == null)) daily.q.deleteDay.run(date, p.id);
    else daily.q.upsertDay.run(date, p.id, ...v);
    daily.q.upsertPlan.run(year, p.id, numOrNull(req.body[`${p.id}_output_plan`]), numOrNull(req.body[`${p.id}_revenue_plan`]));
  }
  flash(req, 'success', `Đã lưu số liệu ngày ${date.split('-').reverse().join('/')}.`);
  res.redirect('/admin/daily?date=' + date);
});

// ================= Nhập danh sách cổ đông (dán từ Excel: Họ tên | Số CCCD) =================
router.get('/shareholders/import', (req, res) => {
  res.render('admin/shareholders-import', { COMPANIES, company: COMPANY_CODES[0], text: '', result: null, error: null });
});

router.post('/shareholders/import', requireCsrf, (req, res) => {
  const company = COMPANY_CODES.includes(req.body.company) ? req.body.company : '';
  const text = String(req.body.list || '');
  if (!company || !text.trim()) {
    return res.status(422).render('admin/shareholders-import', { COMPANIES, company: company || COMPANY_CODES[0], text, result: null, error: 'Chọn công ty và dán danh sách cổ đông.' });
  }
  const result = { created: [], linked: [], already: [], skipped: [] };
  const findByKey = db.prepare("SELECT * FROM users WHERE name_key = ? AND role = 'shareholder'");
  const usernameTaken = db.prepare('SELECT 1 FROM users WHERE username = ?');
  const insertUser = db.prepare("INSERT INTO users (username, password_hash, role, display_name, name_key, initial_pw) VALUES (?, ?, 'shareholder', ?, ?, 1)");
  const hasLink = db.prepare('SELECT 1 FROM user_companies WHERE user_id = ? AND company = ?');
  const addLink = db.prepare('INSERT OR IGNORE INTO user_companies (user_id, company) VALUES (?, ?)');
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const parts = line.split(/\t|;|,(?=\s*\d)/).map((x) => x.trim()).filter(Boolean);
    const name = (parts[0] || '').replace(/\s+/g, ' ').slice(0, 80);
    const id = (parts[1] || '').replace(/\D/g, '');
    const key = nameKey(name);
    if (!key || !/^(\d{9}|\d{12})$/.test(id)) {
      if (i === 0 && !/\d/.test(line)) return; // dòng tiêu đề
      result.skipped.push({ line: i + 1, name: name || line.slice(0, 40), reason: !key ? 'Thiếu họ tên' : 'Số CCCD/CMND phải gồm 12 (hoặc 9) chữ số' });
      return;
    }
    // Cùng họ tên và cùng số CCCD -> cùng một người (có thể đã là cổ đông công ty khác)
    const same = findByKey.all(key).find((c) => bcrypt.compareSync(id, c.password_hash));
    if (same) {
      if (hasLink.get(same.id, company)) result.already.push(name);
      else { addLink.run(same.id, company); result.linked.push(name); }
      return;
    }
    let username = 'cd.' + key.slice(0, 24);
    for (let n = 2; usernameTaken.get(username); n += 1) username = 'cd.' + key.slice(0, 24) + '.' + n;
    const uid = Number(insertUser.run(username, bcrypt.hashSync(id, 10), name, key).lastInsertRowid);
    addLink.run(uid, company);
    result.created.push(name);
  });
  // Không giữ lại danh sách (có số CCCD) trong form sau khi nhập
  res.render('admin/shareholders-import', { COMPANIES, company, text: '', result, error: null });
});

// ================= Tài khoản =================
router.get('/account', (req, res) => res.render('admin/account', { error: null }));

router.post('/account', requireCsrf, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  const { current = '', password = '', confirm = '' } = req.body;
  let error = null;
  if (!user || !bcrypt.compareSync(current, user.password_hash)) error = 'Mật khẩu hiện tại không đúng.';
  else if (password.length < 10) error = 'Mật khẩu mới cần ít nhất 10 ký tự.';
  else if (password !== confirm) error = 'Xác nhận mật khẩu không khớp.';
  if (error) return res.status(422).render('admin/account', { error });
  db.prepare('UPDATE users SET password_hash = ?, initial_pw = 0 WHERE id = ?').run(bcrypt.hashSync(password, 12), user.id);
  flash(req, 'success', 'Đã đổi mật khẩu.');
  res.redirect('/admin/account');
});

module.exports = router;
