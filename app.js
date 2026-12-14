/* ==========================================================================
 *  app.js —— 全站交互逻辑（原生 JavaScript，无任何依赖）
 * --------------------------------------------------------------------------
 *  这个文件负责四件事：
 *    1. 把 config.js 里的数据填进页面
 *    2. 开场视频 → 主界面的平滑过渡
 *    3. 卡片悬停 / 长按时的「人物视线」图片切换
 *    4. 点击卡片时的毛玻璃 + FLIP 放大详情弹窗
 *
 *  全程用 IIFE 包起来，避免变量污染全局空间。
 *  所有可能出错的地方都做了兜底：视频挂了、图片挂了、配置缺字段，
 *  页面都不会白屏，只会安静地降级。
 * ========================================================================== */

(function () {
  'use strict';

  /* ------------------------------------------------------------------
   * 0. 准备工作：读取配置 + 小工具
   * ------------------------------------------------------------------ */

  const CFG = window.SITE_CONFIG;

  // 没拿到配置就直接提示，不让页面变成一堆 undefined
  if (!CFG) {
    document.body.innerHTML =
      '<p style="padding:40px;font:16px sans-serif;color:#c94069">' +
      '配置没加载：请确认 config.js 和 index.html 在同一个文件夹里。</p>';
    return;
  }

  const $ = function (id) { return document.getElementById(id); };

  // 是否偏好减少动画（系统设置）
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // 判断是不是触屏设备：用 hover:none 判定，比 UA 字符串可靠
  const isTouch = window.matchMedia('(hover: none)').matches ||
                  ('ontouchstart' in window && navigator.maxTouchPoints > 0);

  // HTML 转义：配置里的文字原样显示，避免特殊字符把结构搞乱
  function esc(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 链接安全检查：只放行 http/https/mailto，防止误填 javascript: 这类协议
  function safeUrl(url) {
    if (!url) return '';
    var s = String(url).trim();
    return /^(https?:\/\/|mailto:)/i.test(s) ? s : '';
  }

  // 往指定元素写文字，空值就写空字符串（不会显示 undefined）
  function putText(id, text) {
    var el = $(id);
    if (el) el.textContent = text === null || text === undefined ? '' : String(text);
  }

  // 把一段已经转义好的文本里的大数字（带千分位或 4 位以上）包成可滚动的 span。
  // 只挑 31,035 / 2,485 / 2,497 这种「成果数字」，年份 2026、小数 3.4K 不动，
  // 免得整屏数字乱跳。返回的是 HTML 片段，所以调用处要拼接而不是 textContent。
  function decorateNumbers(text) {
    return String(text).replace(/\d{1,3}(?:,\d{3})+|\b\d{4,}\b/g, function (raw) {
      var value = raw.replace(/,/g, '');
      return '<span class="count-up" data-value="' + value + '">' + raw + '</span>';
    });
  }

  /* ------------------------------------------------------------------
   * 1. 把配置里的数据填进页面
   * ------------------------------------------------------------------ */

  const profile = CFG.profile || {};
  const introCfg = CFG.intro || {};
  const gazeCfg = CFG.gaze || {};
  const uiCfg = CFG.ui || {};
  const assets = CFG.assets || {};

  // 1.1 开场文案：按钮文字和提示都从配置读，改文案不用碰代码
  putText('introName', '你好，我是' + (profile.name || ''));
  putText('introRole', profile.role);
  putText('enterLabel', introCfg.enterLabel);
  putText('skipLabel', introCfg.skipLabel);
  putText('introHint', introCfg.hint);

  // 图片切换时间也由配置控制，写进 CSS 变量里
  if (gazeCfg.transitionMs) {
    document.documentElement.style.setProperty('--gaze-duration', gazeCfg.transitionMs + 'ms');
  }

  // 1.2 分享预览：把 config.js 里的标题 / 描述 / 缩略图同步到 og / twitter meta。
  // 社交平台要求缩略图是完整网址，所以把 assets/xxx 这类相对路径补全成绝对地址。
  (function setupShareMeta() {
    var share = CFG.share || {};
    function setMeta(attr, key, value) {
      if (!value) return;
      var el = document.querySelector('meta[' + attr + '="' + key + '"]');
      if (el) el.setAttribute('content', value);
    }
    var title = share.title || profile.name || '个人作品集';
    var desc = share.description || profile.role || '';
    ['og:title', 'twitter:title'].forEach(function (k) {
      setMeta('property', k, title);
      setMeta('name', k, title);
    });
    ['og:description', 'twitter:description'].forEach(function (k) {
      setMeta('property', k, desc);
      setMeta('name', k, desc);
    });
    // 相对路径补全为绝对地址：new URL(相对, 当前页面地址)
    var img = share.image || assets.portraitDefault;
    var absolute = '';
    if (img) {
      try { absolute = new URL(img, window.location.href).href; }
      catch (e) { absolute = img; }
    }
    ['og:image', 'twitter:image'].forEach(function (k) {
      setMeta('property', k, absolute);
      setMeta('name', k, absolute);
    });
  })();

  /* ------------------------------------------------------------------
   * 2. 视线图片引擎
   * ------------------------------------------------------------------
   * 降级思路说明：
   *   真正的视线追踪 = 摄像头 + 人脸关键点模型，重且容易翻车。
   *   这里用的是「预渲染图」方案：素材本身就是人物望向不同方向的成品图，
   *   悬停哪张卡片就淡入对应的那张。效果稳定、零依赖、手机上也能跑。
   *
   *   如果将来要升级到实时识别，
   *   只需要在这里把「按 key 取图」换成「按识别到的方向取图」，
   *   下面的卡片渲染和弹窗代码完全不用动。
   * ------------------------------------------------------------------ */

  var baseImg = $('portraitBase');
  var gazeImg = $('portraitGaze');
  var currentGazeKey = null;

  // 设置默认人像；空路径时不设置 src，避免出现裂图图标
  if (baseImg && assets.portraitDefault) baseImg.src = assets.portraitDefault;

  // 图片加载失败时的兜底：上层淡出，露出的默认图就是安全状态
  if (gazeImg) {
    gazeImg.addEventListener('error', function () {
      gazeImg.classList.remove('is-shown');
      currentGazeKey = null;
    });
  }

  // 提前把所有视线图加载一遍，悬停时不会白闪一下
  (function preloadGazeImages() {
    var all = assets.gaze || {};
    Object.keys(all).forEach(function (key) {
      if (!all[key]) return;
      var img = new Image();
      img.src = all[key];
    });
  })();

  /**
   * 显示某张卡片对应的视线图
   * @param {HTMLElement} cardEl 卡片 DOM 节点
   */
  function showGaze(cardEl) {
    if (!gazeImg || !cardEl) return;

    var key = cardEl.dataset.gazeKey;
    var src = (assets.gaze || {})[key];

    // 这张卡片没配视线图 → 保持当前状态，不强行切图
    if (!src) return;
    if (currentGazeKey === key) return;

    currentGazeKey = key;
    gazeImg.src = src;
    gazeImg.classList.add('is-shown');

    // 桌面端同步高亮当前卡片，视觉上形成呼应
    document.querySelectorAll('.spot').forEach(function (c) {
      c.classList.toggle('is-active', c === cardEl);
    });
  }

  /** 恢复默认人像 */
  function clearGaze() {
    if (gazeImg) gazeImg.classList.remove('is-shown');
    currentGazeKey = null;
    document.querySelectorAll('.spot').forEach(function (c) {
      c.classList.remove('is-active');
    });
  }

  /* ------------------------------------------------------------------
   * 3. 生成封面票券热区
   * ------------------------------------------------------------------
   * 封面图上本来就有 4 张票券卡片（印在图片里），这里在每个票券位置
   * 叠一个透明按钮：悬停时切换人物视线图 + 浮出红色按钮，
   * 点击时打开详情面板。位置数据来自 config.js 的 hot 字段。
   * ------------------------------------------------------------------ */

  var spotsWrap = $('spots');
  var cardsData = Array.isArray(CFG.cards) ? CFG.cards : [];
  var firstSpot = null;          // 第一张票券，用于进入后的呼吸引导
  var hintTimer = null;          // 引导自动结束的定时器

  /** 取消呼吸引导：用户一交互（悬停 / 点击 / 长按）或时间到就调用 */
  function stopSpotHint() {
    document.querySelectorAll('.spot.is-hinting').forEach(function (s) {
      s.classList.remove('is-hinting');
    });
    if (hintTimer) { clearTimeout(hintTimer); hintTimer = null; }
  }

  cardsData.forEach(function (data, index) {
    var spot = document.createElement('button');
    spot.type = 'button';
    spot.className = 'spot';
    spot.dataset.id = data.id || '';
    spot.dataset.gazeKey = data.gazeKey || '';
    spot.setAttribute('aria-label', (data.title || '详情') + '，查看详情');

    // 用配置里的百分比坐标 + 旋转角度定位热区，与封面图里的票券对齐
    var hot = data.hot || {};
    spot.style.left = (hot.left || 0) + '%';
    spot.style.top = (hot.top || 0) + '%';
    spot.style.width = (hot.width || 20) + '%';
    spot.style.height = (hot.height || 16) + '%';
    spot.style.transform = 'rotate(' + (hot.rotate || 0) + 'deg)';

    var arrowSvg =
      '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">' +
      '<path d="M7 17L17 7M9 7h8v8" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    // 红色「查看详情 ↗」胶囊：默认藏在票券下方，悬停/长按时浮出。
    // 它是 span，点击会冒泡到热区按钮，由下面的 click 处理打开弹窗。
    spot.innerHTML =
      '<span class="spot__cta">' +
        esc(uiCfg.ctaLabel || '查看详情') + arrowSvg +
      '</span>';

    spotsWrap.appendChild(spot);
    if (index === 0) firstSpot = spot;

    /* ----- 桌面：鼠标悬停 / 键盘聚焦时切换人物视线图 ----- */
    spot.addEventListener('mouseenter', function () {
      stopSpotHint();
      if (!isTouch) showGaze(spot);
    });
    spot.addEventListener('mouseleave', function () {
      if (!isTouch) clearGaze();
    });
    spot.addEventListener('focus', function () { stopSpotHint(); showGaze(spot); });
    spot.addEventListener('blur', function () { clearGaze(); });

    /* ----- 手机：长按切换视线图 -----
     * 按住 gazeCfg.mobileHoldMs 毫秒后触发，松手后保留 1.6 秒再恢复。
     * 支持的设备会给一下轻微震动作为反馈。
     */
    var holdTimer = null;
    var restoreTimer = null;
    var holdTriggered = false;

    spot.addEventListener('pointerdown', function (e) {
      if (!isTouch || e.pointerType === 'mouse') return;
      holdTriggered = false;
      clearTimeout(holdTimer);
      clearTimeout(restoreTimer);

      holdTimer = setTimeout(function () {
        holdTriggered = true;
        stopSpotHint();
        showGaze(spot);
        if (navigator.vibrate) navigator.vibrate(15);
      }, gazeCfg.mobileHoldMs || 420);
    });

    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (evt) {
      spot.addEventListener(evt, function () {
        clearTimeout(holdTimer);
        if (holdTriggered) {
          clearTimeout(restoreTimer);
          restoreTimer = setTimeout(clearGaze, 1600);
        }
      });
    });

    /* ----- 点击热区：打开详情 -----
     * 长按后浏览器有时补发 click，用 holdTriggered 拦掉，
     * 避免只是预览人物动作却弹出详情。
     */
    spot.addEventListener('click', function (e) {
      stopSpotHint();
      if (holdTriggered) {
        holdTriggered = false;
        e.preventDefault();
        return;
      }
      openModal(spot, data, index);
    });
  });

  /* ------------------------------------------------------------------
   * 4. 详情弹窗
   * ------------------------------------------------------------------ */

  var modal = $('modal');
  var modalPanel = $('modalPanel');
  var modalBody = $('modalBody');
  var modalBackdrop = $('modalBackdrop');
  var modalClose = $('modalClose');
  var lastFocusedEl = null;   // 记住打开弹窗前的焦点，关闭时还回去
  var currentIndex = 0;       // 当前打开的是第几张卡片，用于「上一个 / 下一个」翻页

  /**
   * 按图2的米黄纸质风格生成详情面板内容。
   * 结构：编号/标签 → 大标题 → 描述 → 分隔线 → 职责 → 技术标签 →
   *       红色跳转按钮 → 成果 → 底部署名栏。
   * 原则：字段是空的（"" 或 []）就整块不渲染，不留空标题。
   */
  function renderModalHTML(data, index) {
    var html = '';
    var profile = CFG.profile || {};
    var idx = typeof index === 'number' ? index : 0;

    // 顶部：编号 / 英文标签，如 "03 / OPEN SOURCE"
    html += '<p class="paper__eyebrow">' +
            esc(data.number) + ' / ' + esc(data.tag) + '</p>';

    // 大标题（id 固定，配合弹窗的 aria-labelledby）
    html += '<h2 class="paper__title" id="modalTitle">' + esc(data.title) + '</h2>';

    // 副标题（公司 / 时间），图2里是标题下的一行小字
    if (data.subtitle) {
      html += '<p class="paper__subtitle">' + esc(data.subtitle) + '</p>';
    }

    // 简要描述
    if (data.summary) {
      html += '<p class="paper__summary">' + decorateNumbers(esc(data.summary)) + '</p>';
    }

    // 分隔线
    html += '<div class="paper__rule"></div>';

    var hasBody = false;

    // 项目分组（仅项目卡片用）：每个项目一个小标题 + 一行元信息 + 若干短点。
    // 这样 4 个项目各自成组，不会挤成一长段；其它卡片没有 groups 就自动跳过。
    if (data.groups && data.groups.length) {
      hasBody = true;
      html += '<div class="paper__groups">';
      data.groups.forEach(function (group) {
        html += '<div class="paper__group">';
        html += '<h3 class="paper__group-title">' +
                esc(group.title || '') + '</h3>';
        if (group.meta) {
          html += '<p class="paper__group-meta">' + esc(group.meta) + '</p>';
        }
        if (group.points && group.points.length) {
          html += '<ul class="paper__group-points">';
          group.points.forEach(function (point) {
            html += '<li class="paper__group-point">' + decorateNumbers(esc(point)) + '</li>';
          });
          html += '</ul>';
        }
        html += '</div>';
      });
      html += '</div>';
    }

    // 个人职责：编号列表，像图2里的一条条说明
    if (data.duties && data.duties.length) {
      hasBody = true;
      html += '<div class="paper__section">';
      data.duties.forEach(function (item, i) {
        html += '<p class="paper__para"><span class="paper__num">' +
                String(i + 1).padStart(2, '0') + '</span>' + decorateNumbers(esc(item)) + '</p>';
      });
      html += '</div>';
    }

    // 技术栈：图2里的 Code / markola / 效率工具 那种小标签
    if (data.stack && data.stack.length) {
      hasBody = true;
      html += '<div class="paper__tags">';
      data.stack.forEach(function (item) {
        html += '<span class="paper__tag">' + esc(item) + '</span>';
      });
      html += '</div>';
    }

    // 个人成果：带小圆点的列表
    if (data.results && data.results.length) {
      hasBody = true;
      html += '<div class="paper__section">';
      data.results.forEach(function (item) {
        html += '<p class="paper__result"><span class="paper__bullet">●</span>' +
                decorateNumbers(esc(item)) + '</p>';
      });
      html += '</div>';
    }

    // 全部字段都空：一句温和占位
    if (!hasBody) {
      html += '<p class="paper__empty">' +
              esc(uiCfg.emptyLabel || '内容待补充，这里先留个空位。') + '</p>';
    }

    // 相关链接：图2里的红色「在 GitHub 查看项目」按钮
    if (data.links && data.links.length) {
      var validLinks = data.links.filter(function (link) {
        return link && safeUrl(link.url);
      });
      if (validLinks.length) {
        html += '<div class="paper__links">';
        validLinks.forEach(function (link) {
          html += '<a href="' + esc(safeUrl(link.url)) + '" target="_blank" ' +
                  'rel="noopener noreferrer" class="paper__link">' +
                  esc(link.label || '查看链接') +
                  '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">' +
                  '<path d="M7 17L17 7M9 7h8v8" fill="none" stroke="currentColor" ' +
                  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
                  '</a>';
        });
        html += '</div>';
      }
    }

    // 底部署名栏：最左「上一个」，接着名字和联系方式，最右「下一个」。
    // 联系方式是加粗文字，点一下发邮件 / 拨号；邮箱和电话各带一个独立复制按钮。
    var contacts = profile.contacts || {};
    var contactLinks = [];
    if (contacts.email) {
      contactLinks.push({
        icon: '📫', label: contacts.email, href: 'mailto:' + contacts.email,
        copy: contacts.email, copyLabel: uiCfg.emailCopyLabel || '复制邮箱'
      });
    }
    if (contacts.phone) {
      contactLinks.push({
        icon: '📞', label: contacts.phone, href: 'tel:' + contacts.phone,
        copy: contacts.phone, copyLabel: uiCfg.phoneCopyLabel || '复制电话'
      });
    }

    // 翻页按钮放进署名栏两端：上一个贴最左，下一个占最右端
    var hasNav = cardsData.length > 1;
    var prevDisabled = idx === 0 ? ' disabled' : '';
    var nextDisabled = idx === cardsData.length - 1 ? ' disabled' : '';

    html += '<div class="paper__footer">';
    if (hasNav) {
      html += '<button type="button" class="paper__nav-btn" data-nav="-1"' + prevDisabled + '>' +
                '<span aria-hidden="true">←</span> ' + esc(uiCfg.prevLabel || '上一个') +
              '</button>';
    }
    html += '<span class="paper__footer-name">' + esc(profile.name || '') + '</span>';
    if (contactLinks.length) {
      html += '<span class="paper__footer-contact">';
      contactLinks.forEach(function (item, i) {
        if (i) html += '<span class="paper__footer-sep">·</span>';
        // 每个联系方式连同自己的复制按钮包成一组，窄屏换行时不会把按钮单独甩下去
        html += '<span class="paper__contact-item">';
        html += '<a href="' + esc(item.href) + '"><span class="paper__footer-icon">' +
                item.icon + '</span>' + esc(item.label) + '</a>';
        if (item.copy) {
          html += '<button type="button" class="paper__copy" data-copy="' + esc(item.copy) + '" ' +
                  'aria-label="' + esc(item.copyLabel || '复制') + '" title="' +
                  esc(item.copyLabel || '复制') + '">' +
                  '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">' +
                  '<rect x="9" y="9" width="11" height="11" rx="2" fill="none" stroke="currentColor" ' +
                  'stroke-width="1.8"/><path d="M5 15V5a2 2 0 0 1 2-2h8" fill="none" ' +
                  'stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>' +
                  '</button>';
        }
        html += '</span>';
      });
      html += '</span>';
    }
    if (hasNav) {
      html += '<button type="button" class="paper__nav-btn" data-nav="1"' + nextDisabled + '>' +
                esc(uiCfg.nextLabel || '下一个') + ' <span aria-hidden="true">→</span>' +
              '</button>';
    }
    html += '</div>';

    // 页码单独留在下一行居中
    if (hasNav) {
      html += '<nav class="paper__nav" aria-label="切换项目">' +
              '<span class="paper__nav-count">' + (idx + 1) + ' / ' + cardsData.length + '</span>' +
              '</nav>';
    }

    return html;
  }

  /**
   * 数字滚动：面板里带 .count-up 的数字进入视口时，从 0 跑到目标值。
   * 用 IntersectionObserver，面板滚动到哪、数字就到哪再动，不是一次性全跑完。
   * 千分位逗号保留；减少动画偏好下直接显示终值，不折腾。
   */
  function startCountUp() {
    var nodes = modalBody ? modalBody.querySelectorAll('.count-up') : [];
    if (!nodes.length) return;

    function run(el) {
      if (el.dataset.done) return;
      el.dataset.done = '1';
      var target = parseInt(el.dataset.value, 10) || 0;
      if (reduceMotion) { el.textContent = target.toLocaleString('en-US'); return; }

      var origin = el.textContent;              // 保留原格式（含千分位）做长度参照
      var duration = 1100;
      var start = performance.now();

      function frame(now) {
        var t = Math.min((now - start) / duration, 1);
        var eased = 1 - Math.pow(1 - t, 3);     // easeOutCubic：先快后慢，收得优雅
        var current = Math.round(target * eased);
        el.textContent = current.toLocaleString('en-US');
        if (t < 1) requestAnimationFrame(frame);
        else el.textContent = origin;           // 结束换回原始字符串，保证格式一字不差
      }
      requestAnimationFrame(frame);
    }

    if (!('IntersectionObserver' in window)) {
      nodes.forEach(function (el) { run(el); });
      return;
    }

    // root 用弹窗面板本身：面板内滚动时才触发，页面背景不参与
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        run(entry.target);
        observer.unobserve(entry.target);
      });
    }, { root: modalPanel, threshold: 0.1 });
    nodes.forEach(function (el) { observer.observe(el); });
  }

  /**
   * 打开弹窗，并做 FLIP 动画。
   * FLIP = First（卡片在哪）→ Last（弹窗在哪）→ Invert（倒推位移差）→ Play（动画归位）。
   * 视觉效果就是：弹窗从被点击的那张卡片的位置放大长出来。
   */
  function openModal(cardEl, data, index) {
    if (!modal || !modalPanel) return;

    // 只有第一次打开才记焦点；翻页时保留最初的来源，关闭后焦点能正确还回去
    if (modal.hidden) lastFocusedEl = document.activeElement;
    currentIndex = typeof index === 'number' ? index : 0;
    modalBody.innerHTML = renderModalHTML(data, currentIndex);

    // First：记下卡片的屏幕位置和尺寸
    var from = cardEl.getBoundingClientRect();

    // 先把弹窗显示出来（但还没加 is-open，遮罩仍是透明的）
    modal.hidden = false;

    // 数字滚动：必须在面板可见后再启动，否则 IntersectionObserver 的
    // root（modalPanel）还是 display:none，观察不到数字，动画就不会跑
    startCountUp();

    // Last：弹窗最终会停在哪个位置
    var to = modalPanel.getBoundingClientRect();

    // 防止除以 0（极端情况下面板尺寸为 0）
    if (!to.width || !to.height) {
      modal.classList.add('is-open');
      return;
    }

    // Invert：算出「终点 → 起点」需要位移多少、缩放多少
    var dx = (from.left + from.width / 2) - (to.left + to.width / 2);
    var dy = (from.top + from.height / 2) - (to.top + to.height / 2);
    var sx = from.width / to.width;
    var sy = from.height / to.height;

    // 关掉过渡，直接把面板摆到卡片的位置上（这一步不能有动画）
    modalPanel.style.transition = 'none';
    modalPanel.style.transformOrigin = 'center center';
    modalPanel.style.transform =
      'translate(' + dx + 'px, ' + dy + 'px) scale(' + sx + ', ' + sy + ')';
    modalPanel.style.opacity = '0.4';

    // 强制浏览器立即应用上面的起点样式
    void modalPanel.offsetWidth;

    // Play：恢复过渡，加 is-open（毛玻璃淡入），transform 归零 = 弹回终点
    requestAnimationFrame(function () {
      modalPanel.style.transition = '';
      modal.classList.add('is-open');
      modalPanel.style.transform = '';
      modalPanel.style.opacity = '';
    });

    // 打开期间锁住页面滚动，焦点移到弹窗里
    document.body.style.overflow = 'hidden';
    if (modalClose) modalClose.focus();
  }

  /** 关闭弹窗 */
  function closeModal() {
    if (!modal || modal.hidden) return;

    modal.classList.remove('is-open');

    // 关闭时轻微缩小，配合遮罩淡出
    if (!reduceMotion && modalPanel) {
      modalPanel.style.transform = 'scale(0.96)';
    }

    var delay = reduceMotion ? 0 : 520;
    setTimeout(function () {
      modal.hidden = true;
      if (modalPanel) {
        modalPanel.style.transform = '';
        modalPanel.style.opacity = '';
      }
      document.body.style.overflow = '';
      // 把焦点还给当初点开弹窗的那张卡片
      if (lastFocusedEl && typeof lastFocusedEl.focus === 'function') {
        lastFocusedEl.focus();
      }
    }, delay);
  }

  if (modalClose) modalClose.addEventListener('click', closeModal);
  if (modalBackdrop) modalBackdrop.addEventListener('click', closeModal);

  /**
   * 翻页：点「上一个 / 下一个」时只替换面板内容，不重放 FLIP 动画。
   * 用事件委托，因为按钮是每次渲染动态生成的；滚动位置回到顶部再看新内容。
   */
  if (modalBody) {
    modalBody.addEventListener('click', function (e) {
      // 翻页按钮
      var btn = e.target.closest('.paper__nav-btn');
      if (btn && !btn.disabled) {
        var step = parseInt(btn.dataset.nav, 10);
        var next = currentIndex + step;
        if (next < 0 || next >= cardsData.length) return;
        currentIndex = next;
        modalBody.innerHTML = renderModalHTML(cardsData[next], next);
        modalPanel.scrollTop = 0;
        startCountUp();
        return;
      }

      // 复制按钮：邮箱和电话各一个，靠 data-copy 区分各自复制的内容
      var copyBtn = e.target.closest('.paper__copy');
      if (copyBtn) {
        e.preventDefault();
        copyText(copyBtn.dataset.copy || '', copyBtn);
      }
    });
  }

  /**
   * 复制文字到剪贴板，成功后按钮短暂变成「已复制」再还原。
   * 现代浏览器用 navigator.clipboard；file:// 本地打开或旧浏览器会被禁，
   * 降级到隐藏 textarea + execCommand，保证双击 index.html 也能用。
   */
  function copyText(text, btn) {
    if (!text) return;
    function done() {
      var old = btn.innerHTML;
      btn.classList.add('is-copied');
      btn.textContent = uiCfg.copiedLabel || '已复制';
      setTimeout(function () {
        btn.classList.remove('is-copied');
        btn.innerHTML = old;
      }, 1800);
    }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) done();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  // 键盘：Esc 关闭弹窗；Tab 焦点锁在弹窗内部（简易焦点陷阱）
  document.addEventListener('keydown', function (e) {
    if (!modal || modal.hidden) return;

    if (e.key === 'Escape') {
      closeModal();
      return;
    }

    if (e.key === 'Tab') {
      var focusables = modalPanel.querySelectorAll(
        'button, a[href], [tabindex]:not([tabindex="-1"])'
      );
      if (!focusables.length) return;
      var first = focusables[0];
      var last = focusables[focusables.length - 1];

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  /* ------------------------------------------------------------------
   * 5. 开场视频 → 主界面
   * ------------------------------------------------------------------ */

  var intro = $('intro');
  var main = $('main');
  var video = $('introVideo');
  var introFallback = $('introFallback');
  var entered = false;

  // 5.1 设置视频和兜底图地址
  if (video && assets.introVideo) video.src = assets.introVideo;
  if (introFallback) {
    var fallbackSrc = introCfg.fallbackImage || assets.portraitDefault;
    if (fallbackSrc) introFallback.style.backgroundImage = 'url("' + fallbackSrc + '")';
  }

  /**
   * 视频播放失败时的降级：显示兜底图。
   * 开场层依然可以点击进入，功能完全不受影响。
   */
  function showVideoFallback() {
    if (introFallback) introFallback.classList.add('is-shown');
    if (video) video.style.opacity = '0';
  }

  if (video) {
    var videoReady = false;

    video.addEventListener('canplay', function () { videoReady = true; });

    video.addEventListener('error', function () {
      showVideoFallback();
    });

    // 自动播放可能被浏览器拦截（尤其是移动端），捕获错误后改用兜底图
    var playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(function () { showVideoFallback(); });
    }

    // 3 秒还没准备好就显示兜底图，避免开场是一块黑屏
    setTimeout(function () {
      if (!videoReady && video.readyState < 2) showVideoFallback();
    }, 3000);

    // 如果配置了自动进入时间，视频结束时自动进主界面
    if (introCfg.autoAdvanceMs > 0) {
      video.addEventListener('ended', function () {
        setTimeout(enterSite, introCfg.autoAdvanceMs);
      });
    }
  } else {
    showVideoFallback();
  }

  /**
   * 进入主界面：开场层淡出放大，主界面淡入上浮。
   * 用 entered 标志保证只执行一次，连点也不会出问题。
   */
  function enterSite() {
    if (entered) return;
    entered = true;

    if (video) video.pause();
    if (intro) intro.classList.add('is-leaving');
    if (main) {
      main.setAttribute('aria-hidden', 'false');
      main.classList.add('is-visible');
    }
    window.scrollTo(0, 0);

    // 动画结束后把开场层彻底移出文档流，省得它还挡着点击
    setTimeout(function () {
      if (intro) intro.style.display = 'none';
    }, reduceMotion ? 0 : 950);

    // 首屏引导：等封面淡入后，让第一张票券呼吸两下，暗示「这里可以点」。
    // 系统偏好减少动画时不启动，用户一交互也会立即取消。
    var hintMs = uiCfg.hintDurationMs || 0;
    if (firstSpot && hintMs > 0 && !reduceMotion) {
      setTimeout(function () {
        firstSpot.classList.add('is-hinting');
        hintTimer = setTimeout(stopSpotHint, hintMs);
      }, 900);
    }
  }

  if (intro) intro.addEventListener('click', enterSite);

  var enterBtn = $('enterBtn');
  if (enterBtn) enterBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    enterSite();
  });

  var skipBtn = $('skipBtn');
  if (skipBtn) skipBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    enterSite();
  });

})();
