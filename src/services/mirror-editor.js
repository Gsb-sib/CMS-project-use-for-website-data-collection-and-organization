const crypto = require('node:crypto');
const cheerio = require('cheerio');
const { assertPublicHttpUrl } = require('../utils/network');

const MAX_MIRROR_BLOCKS = 500;
const MAX_TEXT_LENGTH = 20_000;
const BLOCK_ATTRIBUTE = 'data-cms-block-id';
const BLOCK_TYPE_ATTRIBUTE = 'data-cms-block-type';
const BLOCK_SOURCE_TAG_ATTRIBUTE = 'data-cms-source-tag';
const LINK_LABEL_KEY_ATTRIBUTE = 'data-cms-link-label-key';
const STATIC_TEXT_FIT_ATTRIBUTE = 'data-cms-static-text-fit';
const STATIC_TEXT_FIT_CLASS = 'cms-static-compact-text';
const STATIC_DROPDOWN_ATTRIBUTE = 'data-cms-static-dropdowns';
const STATIC_INTERACTION_ATTRIBUTE = 'data-cms-static-interactions';
const STATIC_FIXED_TOP_ATTRIBUTE = 'data-cms-static-fixed-top';
const BLOCK_ID_PATTERN = /^(?:text|image|video)-[a-f0-9]{16}(?:-\d+)?$/;
const TEXT_TAGS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'caption', 'cite', 'code', 'dd', 'dt', 'em',
  'article', 'div', 'figcaption', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'label',
  'li', 'p', 'pre', 'section', 'small', 'span', 'strong', 'td', 'th', 'time', 'u',
]);
const EXCLUDED_ANCESTORS = 'script,style,noscript,form,[data-cms-disabled-form],button,input,select,textarea,option,template,svg';

function documentWithDoctype($, originalHtml) {
  const doctype = /^\s*<!doctype[^>]*>/i.exec(String(originalHtml || ''))?.[0] || '<!doctype html>';
  return `${doctype}\n${$.html().replace(/^\s*<!doctype[^>]*>\s*/i, '')}`;
}

function blockId(kind, element, index) {
  const parts = [];
  let current = element;
  while (current?.type === 'tag' && parts.length < 12) {
    const parent = current.parent;
    const siblings = parent?.children?.filter((item) => item.type === 'tag' && item.name === current.name) || [];
    parts.unshift(`${current.name}:${Math.max(0, siblings.indexOf(current))}`);
    current = parent;
  }
  const digest = crypto.createHash('sha256')
    .update(`${kind}|${parts.join('/')}|${index}`)
    .digest('hex')
    .slice(0, 16);
  return `${kind}-${digest}`;
}

function hasExcludedAncestor($, element) {
  return $(element).is(EXCLUDED_ANCESTORS) || $(element).parents(EXCLUDED_ANCESTORS).length > 0;
}

function splitTextWhitespace(value) {
  const match = /^(\s*)([\s\S]*?\S)(\s*)$/.exec(String(value || ''));
  return match
    ? { leading: match[1], text: match[2], trailing: match[3] }
    : { leading: '', text: '', trailing: '' };
}

function normalizeLinkLabelText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function linkLabelKey(value) {
  const normalized = normalizeLinkLabelText(value).toLocaleLowerCase();
  return normalized
    ? crypto.createHash('sha256').update(normalized).digest('hex')
    : '';
}

function annotateMirrorLinkLabels(html) {
  const $ = cheerio.load(String(html || ''));
  let changed = false;
  $(`[${BLOCK_ATTRIBUTE}][${BLOCK_TYPE_ATTRIBUTE}="text"]`).each((_, element) => {
    const node = $(element);
    const link = node.is('a') ? node : node.closest('a');
    if (!link.length) return;
    const key = linkLabelKey(node.text());
    if (!key || node.attr(LINK_LABEL_KEY_ATTRIBUTE) === key) return;
    node.attr(LINK_LABEL_KEY_ATTRIBUTE, key);
    changed = true;
  });
  return changed ? documentWithDoctype($, html) : String(html || '');
}

function applyLinkLabelRules(html, rules = [], options = {}) {
  const annotated = annotateMirrorLinkLabels(html);
  const $ = cheerio.load(annotated);
  const ruleMap = new Map((rules || [])
    .filter((rule) => /^[a-f0-9]{64}$/.test(String(rule?.sourceKey || '')))
    .map((rule) => [String(rule.sourceKey), rule]));
  if (!ruleMap.size) return annotated;
  let changed = annotated !== String(html || '');
  let hidden = false;
  $(`[${LINK_LABEL_KEY_ATTRIBUTE}]`).each((_, element) => {
    const node = $(element);
    const rule = ruleMap.get(String(node.attr(LINK_LABEL_KEY_ATTRIBUTE) || ''));
    if (!rule) return;
    const labelText = String(rule.labelText ?? rule.sourceText ?? '');
    if (node.text() !== labelText) {
      node.text(labelText);
      changed = true;
    }
    const link = node.is('a') ? node : node.closest('a');
    if (!link.length) return;
    const targetContentId = Number(rule.targetContentId) || null;
    const targetUrl = targetContentId ? options.resolveContentUrl?.(targetContentId) : '';
    if (targetUrl && link.attr('href') !== targetUrl) {
      link.attr('href', targetUrl);
      changed = true;
    }
    const visible = !(rule.isVisible === false || rule.isVisible === 0 || rule.isVisible === '0');
    if (!visible) {
      hidden = true;
      if (!link.is('[data-cms-link-label-hidden]')) {
        link.attr('data-cms-link-label-hidden', 'true').attr('hidden', '');
        changed = true;
      }
    } else if (link.is('[data-cms-link-label-hidden]')) {
      link.removeAttr('data-cms-link-label-hidden').removeAttr('hidden');
      changed = true;
    }
  });
  if (hidden && !$('style[data-cms-link-label-rules]').length) {
    $('head').append('<style data-cms-link-label-rules>[data-cms-link-label-hidden]{display:none!important}</style>');
    changed = true;
  }
  return changed ? documentWithDoctype($, html) : annotated;
}

function isHiddenMirrorElement($, element) {
  const node = $(element);
  const className = String(node.attr('class') || '');
  const style = String(node.attr('style') || '');
  return node.is('[hidden]')
    || /(?:^|\s)(?:hidden|hide|d-none|invisible)(?:\s|$)/i.test(className)
    || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:;|$)/i.test(style);
}

function containsPublicMirrorHeader($, element) {
  const node = $(element);
  return node.is('header,nav,[role="banner"],[role="navigation"]')
    || node.find(
      'header,nav,[role="banner"],[role="navigation"],'
      + '.ewb-top,.ewb-header,.ewb-nav,.site-header,.main-header,.topbar,.navbar,.navigation',
    ).length > 0;
}

function revealHiddenMirrorHeader($) {
  let changed = false;
  $('.hidden,[hidden],[style]').each((_, element) => {
    if (!isHiddenMirrorElement($, element) || !containsPublicMirrorHeader($, element)) return;
    const node = $(element);
    const inHeader = node.closest(
      '#header,header,[role="banner"],.site-header,.main-header,.topbar,.navbar,.navigation',
    ).length > 0;
    if (!inHeader) return;

    const className = String(node.attr('class') || '')
      .split(/\s+/)
      .filter((name) => !/^(?:hidden|hide|d-none|invisible)$/i.test(name))
      .join(' ');
    if (className) node.attr('class', className);
    else node.removeAttr('class');
    node.removeAttr('hidden');

    const style = String(node.attr('style') || '')
      .replace(/(?:^|;)\s*(?:display|visibility)\s*:\s*(?:none|hidden)\s*;?/gi, ';')
      .replace(/^;|;$/g, '')
      .trim();
    if (style) node.attr('style', style);
    else node.removeAttr('style');
    changed = true;
  });
  return changed;
}

function stabilizeStaticDropdownMenus($) {
  const candidates = [
    'li.mainmenu > dl',
    'li.menu-item > ul',
    'li.dropdown > ul',
    'li.has-sub > ul',
    'li.has-submenu > ul',
    'li.nav-item > ul',
    '.nav_ul li > dl',
    '.nav > ul > li > ul',
    '.navbar > ul > li > ul',
    '.navigation > ul > li > ul',
    '.menu > ul > li > ul',
  ];
  const matched = candidates.some((selector) => $(selector).length > 0);
  if (!matched || $(`style[${STATIC_DROPDOWN_ATTRIBUTE}]`).length) return false;
  $('head').append(`<style ${STATIC_DROPDOWN_ATTRIBUTE}>
li.mainmenu > dl,
li.menu-item > ul,
li.dropdown > ul,
li.has-sub > ul,
li.has-submenu > ul,
li.nav-item > ul,
.nav_ul li > dl,
.nav > ul > li > ul,
.navbar > ul > li > ul,
.navigation > ul > li > ul,
.menu > ul > li > ul {
  display: none !important;
}
li.mainmenu:hover > dl,
li.mainmenu:focus-within > dl,
li.menu-item:hover > ul,
li.menu-item:focus-within > ul,
li.dropdown:hover > ul,
li.dropdown:focus-within > ul,
li.has-sub:hover > ul,
li.has-sub:focus-within > ul,
li.has-submenu:hover > ul,
li.has-submenu:focus-within > ul,
li.nav-item:hover > ul,
li.nav-item:focus-within > ul,
.nav_ul li:hover > dl,
.nav_ul li:focus-within > dl,
.nav > ul > li:hover > ul,
.nav > ul > li:focus-within > ul,
.navbar > ul > li:hover > ul,
.navbar > ul > li:focus-within > ul,
.navigation > ul > li:hover > ul,
.navigation > ul > li:focus-within > ul,
.menu > ul > li:hover > ul,
.menu > ul > li:focus-within > ul {
  display: block !important;
}
</style>`);
  return true;
}

function stabilizeFixedTopOverlap($) {
  if ($(`script[${STATIC_FIXED_TOP_ATTRIBUTE}]`).length) return false;
  const hasTopCandidate = $('body > *').toArray().some((element) => {
    const node = $(element);
    const tagName = String(element?.name || '').toLowerCase();
    const id = String(node.attr('id') || '');
    const className = String(node.attr('class') || '');
    const style = String(node.attr('style') || '');
    const identity = `${id} ${className}`;
    const isHeaderLike = tagName === 'header'
      || tagName === 'nav'
      || /(?:^|[\s_-])(?:header|topbar|top-nav|navbar|navigation|nav|site-header|main-header)(?:$|[\s_-])/i.test(identity);
    if (!isHeaderLike) return false;
    return /position\s*:\s*(?:fixed|sticky)/i.test(style)
      || /(?:^|[\s_-])(?:fixed|fixed-top|sticky|sticky-top|navbar-fixed|navbar_custom)(?:$|[\s_-])/i.test(identity);
  });
  if (!hasTopCandidate) return false;

  $('head').append(`<style ${STATIC_FIXED_TOP_ATTRIBUTE}>
body.cms-mirror-fixed-top-offset{padding-top:var(--cms-mirror-fixed-top-offset,0px)!important;box-sizing:border-box!important}
</style>`);
  $('body').append(`<script ${STATIC_FIXED_TOP_ATTRIBUTE}>
(function(){
  if (window.__cmsStaticFixedTopOffset) return;
  window.__cmsStaticFixedTopOffset = true;
  function alphaOf(color){
    var match = /rgba?\\(([^)]+)\\)/i.exec(String(color || ''));
    if (!match) return 1;
    var parts = match[1].split(',').map(function(part){ return part.trim(); });
    return parts.length >= 4 ? Number(parts[3]) || 0 : 1;
  }
  function isOpaqueTopBar(node, style){
    if (alphaOf(style.backgroundColor) > 0.25) return true;
    return Array.prototype.some.call(node.children || [], function(child){
      return alphaOf(getComputedStyle(child).backgroundColor) > 0.25;
    });
  }
  function visibleRect(node){
    var rect = node.getBoundingClientRect();
    var style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return null;
    if (rect.width < Math.min(320, window.innerWidth * 0.45) || rect.height < 20 || rect.height > 220) return null;
    return rect;
  }
  function compensate(){
    var selectors = 'body > header,body > nav,body > [role="banner"],body > [role="navigation"],body > .navbar,body > .navbar_custom,body > .navigation,body > .site-header,body > .main-header,body > .topbar';
    var fixedBars = Array.prototype.slice.call(document.querySelectorAll(selectors)).filter(function(node){
      var style = getComputedStyle(node);
      var rect = visibleRect(node);
      if (!rect) return false;
      if (style.position !== 'fixed' && style.position !== 'sticky') return false;
      if (Math.abs(parseFloat(style.top || '0')) > 8 || rect.top > 8) return false;
      return isOpaqueTopBar(node, style);
    });
    if (!fixedBars.length) return;
    var bottom = fixedBars.reduce(function(value, node){
      return Math.max(value, Math.ceil(node.getBoundingClientRect().bottom));
    }, 0);
    if (!bottom) return;
    var fixedSet = new Set(fixedBars);
    var firstContent = Array.prototype.slice.call(document.body.children).find(function(node){
      if (fixedSet.has(node) || /^(SCRIPT|STYLE|LINK|META|NOSCRIPT)$/i.test(node.tagName || '')) return false;
      var style = getComputedStyle(node);
      if (style.position === 'fixed' || style.display === 'none' || style.visibility === 'hidden') return false;
      var rect = node.getBoundingClientRect();
      return rect.height > 30 && rect.width > Math.min(320, window.innerWidth * 0.45);
    });
    if (!firstContent) return;
    var firstTop = firstContent.getBoundingClientRect().top;
    if (firstTop >= bottom - 1) return;
    document.documentElement.style.setProperty('--cms-mirror-fixed-top-offset', bottom + 'px');
    document.body.classList.add('cms-mirror-fixed-top-offset');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', compensate);
  else compensate();
  window.addEventListener('load', compensate);
  window.addEventListener('resize', compensate);
})();
</script>`);
  return true;
}

function enhanceStaticMirrorInteractions($) {
  const existingScript = $(`script[${STATIC_INTERACTION_ATTRIBUTE}]`).first();
  if (existingScript.length && existingScript.text().includes('prepareCommerceFeedTabs')) return false;
  if (existingScript.length) existingScript.remove();
  const carouselRootSelector = '.wb-slider,.ewb-slider,.ZenCarousel-wrap,.swiper,.swiper-container,.slick-slider,.carousel';
  const carouselSlideSelector = '.wb-slider-ctag,.ewb-slider-ctag,.ZenCarousel-body-dataType-content,.swiper-slide,.slick-slide,.carousel-item';
  const hasInteractiveWidgets = [
    '.home-popup',
    '.popup',
    '.modal',
    '.wb-marquee',
    '.ewb-marquee',
    '.wb-slider',
    '.ewb-slider',
    '.ZenCarousel-wrap',
    '.swiper',
    '.swiper-container',
    '.slick-slider',
    '.carousel',
    '[data-cms-commerce-category-flyout]',
    '.capsule-tabs-item-custom.FeedTabs-item',
    '.capsule-tabs-arrow',
    '[data-cms-preview-href]',
    '[data-cms-preview-mode]',
  ].some((selector) => $(selector).length > 0);
  if (!hasInteractiveWidgets) return false;

  // 静态预览不能依赖源站的轮播脚本；预先显示首张，避免脚本被限制时首屏完全空白。
  $(carouselRootSelector).each((_, root) => {
    const slides = $(root).find(carouselSlideSelector);
    if (slides.length) slides.removeClass('cms-mirror-active-slide').first().addClass('cms-mirror-active-slide');
  });

  $('head').append(`<style ${STATIC_INTERACTION_ATTRIBUTE}>
.wb-marquee,.ewb-marquee{overflow:hidden!important;position:relative!important}
.wb-marquee-items,.ewb-marquee-items{display:flex!important;flex-wrap:nowrap!important;align-items:stretch!important;width:max-content!important;min-width:100%;padding:0!important;margin:0!important;list-style:none!important;animation:cmsMirrorMarquee 32s linear infinite}
.wb-marquee:hover .wb-marquee-items,.ewb-marquee:hover .ewb-marquee-items{animation-play-state:paused}
.wb-marquee-items>li,.ewb-marquee-items>li{float:none!important;position:relative!important;left:auto!important;top:auto!important;display:block!important;flex:0 0 auto!important;margin-right:16px!important}
.wb-slider,.ewb-slider,.ZenCarousel-wrap,.swiper,.swiper-container,.slick-slider,.carousel{position:relative!important;overflow:hidden}
.carousel:has(.carousel_banner_box),.carousel .carousel_wrap,.carousel .carousel_banner_box{overflow:visible!important}
.carousel .carousel_banner_box li{transition:left .55s ease,top .55s ease,width .55s ease,height .55s ease,opacity .55s ease,transform .55s ease!important}
.carousel .paging_list span{cursor:pointer!important}
.wb-slider-ctag,.ewb-slider-ctag,.swiper-slide,.slick-slide,.carousel-item{display:none!important}
.wb-slider-ctag.cms-mirror-active-slide,.ewb-slider-ctag.cms-mirror-active-slide,.swiper-slide.cms-mirror-active-slide,.slick-slide.cms-mirror-active-slide,.carousel-item.cms-mirror-active-slide{display:block!important}
.ZenCarousel-wrap .ZenCarousel-body-dataType-content{visibility:hidden!important;pointer-events:none!important}
.ZenCarousel-wrap .ZenCarousel-body-dataType-content.cms-mirror-active-slide,.ZenCarousel-wrap .ZenCarousel-body-dataType-content.ZenCarousel-item-active{visibility:visible!important;pointer-events:auto!important}
.ProductFeeds-wrap .feeds-goods-item .goods_img,.ProductFeeds-wrap .feeds-goods-item .goods_wrap{position:relative!important;left:auto!important;right:auto!important;top:auto!important;bottom:auto!important;transform:none!important}
.ProductFeeds-wrap .feeds-goods-item .goods_img{display:block!important}
.ProductFeeds-wrap .feeds-goods-item .goods_wrap{display:block!important}
.ProductFeeds-wrap .feeds-grid-cell > a.feeds-goods-item:empty,.ProductFeeds-wrap .feeds-grid-cell > a.goods_item:empty{position:absolute!important;inset:3px!important;height:auto!important;display:block!important;background:transparent!important;z-index:2!important}
.ProductFeeds-wrap .feeds-grid-cell{overflow:hidden!important}
#goodsClassify{z-index:20!important}
.cms-commerce-category-flyout{display:none;position:absolute;left:226px;top:0;width:760px;min-height:436px;max-height:560px;overflow:auto;background:#fff;border-radius:0 12px 12px 0;box-shadow:0 8px 24px rgba(15,23,42,.12);padding:18px 22px;z-index:30;color:#1f2937}
#goodsClassify.cms-commerce-category-open .cms-commerce-category-flyout{display:block}
.cms-commerce-category-flyout__panel{display:none}
.cms-commerce-category-flyout__panel.is-active{display:block}
.cms-commerce-category-flyout__head{font-size:18px;font-weight:600;line-height:28px;margin-bottom:12px;color:#111827}
.cms-commerce-category-flyout__grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:24px;row-gap:14px}
.cms-commerce-category-flyout__group{min-width:0;border-bottom:1px solid #eef2f7;padding-bottom:10px}
.cms-commerce-category-flyout__title{display:flex;align-items:center;justify-content:space-between;color:#111827!important;text-decoration:none!important;font-size:14px;font-weight:600;line-height:22px;margin-bottom:6px}
.cms-commerce-category-flyout__title span:after{content:'›';color:#9ca3af;font-size:18px}
.cms-commerce-category-flyout__leaves{display:flex;flex-wrap:wrap;gap:4px 12px}
.cms-commerce-category-flyout__leaf{max-width:120px;color:#6b7280!important;text-decoration:none!important;font-size:12px;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cms-commerce-category-flyout__leaf:hover,.cms-commerce-category-flyout__title:hover{color:#3069f9!important}
.nav-view-subtitle-itemWrap.cms-commerce-category-active{background:#fff!important;color:#3069f9!important}
.nav-view-subtitle-itemWrap.cms-commerce-category-active .nav-view-subtitle-txt{color:#3069f9!important}
[data-cms-preview-href],[data-cms-preview-mode]{cursor:pointer!important}
[data-cms-preview-href]:focus,[data-cms-preview-mode]:focus{outline:2px solid rgba(48,105,249,.55)!important;outline-offset:2px!important}
.capsule-tabs-item-custom[data-cms-preview-mode].cms-mirror-mode-active{opacity:1!important}
@keyframes cmsMirrorMarquee{0%{transform:translateX(0)}100%{transform:translateX(-50%)}}
</style>`);
  $('body').append(`<script ${STATIC_INTERACTION_ATTRIBUTE}>
(function(){
  if (window.__cmsStaticMirrorInteractions) return;
  window.__cmsStaticMirrorInteractions = true;
  function closest(el, selectors){ return el && el.closest ? el.closest(selectors) : null; }
  function hide(el){ if(!el) return; el.style.setProperty('display','none','important'); el.setAttribute('aria-hidden','true'); }
  function closeOverlay(target){
    var close = closest(target, '.home-popup-del,.close-hover-button,.close-hover-image,.layui-layer-close,.modal-close,.popup-close,.close,[class*="close"],[class*="del"]');
    var overlayClick = closest(target, '.home-popup-modal,.modal-backdrop,.popup-mask,[class*="mask"]');
    if (!close && !overlayClick) return;
    var rootStart = close ? close.parentElement : target;
    var root = closest(rootStart, '.home-popup,.popup,.modal,.dialog,.layui-layer,.adv-popup,.advert-popup,[class*="popup"],[class*="modal"],[class*="dialog"]');
    while (root && root.parentElement && /popup|modal|dialog|layui-layer/i.test(root.parentElement.className || '')) {
      root = root.parentElement;
    }
    if (!root) root = closest(target, '[style*="z-index"],[class*="adv"],[class*="advert"]');
    hide(root || close || overlayClick);
    if (root && root.parentElement) {
      Array.prototype.forEach.call(root.parentElement.children, function(child){
        if (child !== root && /mask|backdrop|modal/i.test(child.className || '')) hide(child);
      });
    }
  }
  document.addEventListener('click', function(event){ closeOverlay(event.target); }, true);

  function activateSlides(root){
    var slides = root.querySelectorAll('.wb-slider-ctag,.ewb-slider-ctag,.ZenCarousel-body-dataType-content,.swiper-slide,.slick-slide,.carousel-item');
    if (slides.length <= 1) return;
    var index = 0;
    function show(next){
      Array.prototype.forEach.call(slides, function(slide, i){ slide.classList.toggle('cms-mirror-active-slide', i === next); });
      index = next;
    }
    show(0);
    setInterval(function(){ show((index + 1) % slides.length); }, 3500);
  }
  Array.prototype.forEach.call(document.querySelectorAll('.wb-slider,.ewb-slider,.ZenCarousel-wrap,.swiper,.swiper-container,.slick-slider,.carousel'), activateSlides);

  function prepareStackedCarousel(box){
    if (!box || box.dataset.cmsMirrorStackedReady) return;
    var list = box.querySelector('ul');
    var items = list ? Array.prototype.slice.call(list.children).filter(function(item){ return item.tagName && item.tagName.toLowerCase() === 'li'; }) : [];
    if (items.length < 2) return;
    box.dataset.cmsMirrorStackedReady = '1';
    var wrap = closest(box, '.carousel_wrap') || box.parentElement;
    var root = closest(box, '.carousel') || wrap || box;
    var dots = wrap ? Array.prototype.slice.call(wrap.querySelectorAll('.paging_list span')) : [];
    var previous = box.querySelector('.prev,.data_btn:not(.btn_next):not(.next)');
    var next = box.querySelector('.next,.btn_next');
    var active = 0;
    var timer = null;

    function scaled(value){
      var base = box.clientWidth || (wrap && wrap.clientWidth) || 990;
      return Math.round(value * Math.max(0.72, Math.min(1.18, base / 990)));
    }
    function slotFor(offset){
      if (offset === 0) return { left: 200, top: 0, width: 580, height: 370, z: 5, opacity: 1, shade: 0, scale: 1 };
      if (offset === 1) return { left: 480, top: 40, width: 450, height: 290, z: 2, opacity: 1, shade: 0.4, scale: 1 };
      if (offset === items.length - 1) return { left: 0, top: 40, width: 450, height: 290, z: 2, opacity: 1, shade: 0.4, scale: 1 };
      return { left: -480, top: 60, width: 450, height: 180, z: 1, opacity: 0, shade: 0.4, scale: 0.92 };
    }
    function show(nextIndex){
      active = (nextIndex + items.length) % items.length;
      items.forEach(function(item, index){
        var offset = (index - active + items.length) % items.length;
        var slot = slotFor(offset);
        item.style.setProperty('position', 'absolute', 'important');
        item.style.setProperty('left', scaled(slot.left) + 'px', 'important');
        item.style.setProperty('top', scaled(slot.top) + 'px', 'important');
        item.style.setProperty('width', scaled(slot.width) + 'px', 'important');
        item.style.setProperty('height', scaled(slot.height) + 'px', 'important');
        item.style.setProperty('z-index', String(slot.z), 'important');
        item.style.setProperty('opacity', String(slot.opacity), 'important');
        item.style.setProperty('transform', 'scale(' + slot.scale + ')', 'important');
        item.style.setProperty('transform-origin', 'center center', 'important');
        var shade = item.querySelector('a > span, span');
        if (shade) shade.style.setProperty('opacity', String(slot.shade), 'important');
      });
      dots.forEach(function(dot, index){ dot.classList.toggle('active_span', index === active); });
    }
    function restart(){
      if (timer) clearInterval(timer);
      timer = setInterval(function(){ show(active + 1); }, 3500);
    }
    if (previous) previous.addEventListener('click', function(event){ event.preventDefault(); show(active - 1); restart(); });
    if (next) next.addEventListener('click', function(event){ event.preventDefault(); show(active + 1); restart(); });
    dots.forEach(function(dot, index){ dot.addEventListener('click', function(event){ event.preventDefault(); show(index); restart(); }); });
    root.addEventListener('mouseenter', function(){ if (timer) clearInterval(timer); });
    root.addEventListener('mouseleave', restart);
    window.addEventListener('resize', function(){ show(active); });
    show(0);
    restart();
  }
  Array.prototype.forEach.call(document.querySelectorAll('.carousel_banner_box'), prepareStackedCarousel);

  function prepareCommerceCategoryFlyout(root){
    if (!root || root.dataset.cmsMirrorCategoryReady) return;
    var flyout = root.querySelector('[data-cms-commerce-category-flyout]');
    var items = Array.prototype.slice.call(root.querySelectorAll('[data-cms-flyout-index]'));
    var panels = flyout ? Array.prototype.slice.call(flyout.querySelectorAll('[data-cms-flyout-panel]')) : [];
    if (!flyout || !items.length || !panels.length) return;
    root.dataset.cmsMirrorCategoryReady = '1';
    var closeTimer = null;
    function setActive(index){
      if (closeTimer) clearTimeout(closeTimer);
      root.classList.add('cms-commerce-category-open');
      items.forEach(function(item){
        item.classList.toggle('cms-commerce-category-active', item.getAttribute('data-cms-flyout-index') === String(index));
        item.classList.toggle('nav-view-subtitle-item-choose', item.getAttribute('data-cms-flyout-index') === String(index));
      });
      panels.forEach(function(panel){
        panel.classList.toggle('is-active', panel.getAttribute('data-cms-flyout-panel') === String(index));
      });
    }
    function scheduleClose(){
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(function(){ root.classList.remove('cms-commerce-category-open'); }, 180);
    }
    items.forEach(function(item){
      var index = item.getAttribute('data-cms-flyout-index');
      item.addEventListener('mouseenter', function(){ setActive(index); });
      item.addEventListener('focusin', function(){ setActive(index); });
      item.addEventListener('click', function(event){
        if (navigatePreviewTarget(item)) return;
        event.preventDefault();
        setActive(index);
      });
      item.addEventListener('keydown', function(event){
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (navigatePreviewTarget(item)) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        setActive(index);
      });
    });
    root.addEventListener('mouseleave', scheduleClose);
    root.addEventListener('mouseenter', function(){ if (closeTimer) clearTimeout(closeTimer); });
    flyout.addEventListener('mouseenter', function(){ if (closeTimer) clearTimeout(closeTimer); });
    flyout.addEventListener('mouseleave', scheduleClose);
  }
  Array.prototype.forEach.call(document.querySelectorAll('#goodsClassify'), prepareCommerceCategoryFlyout);

  function navigatePreviewTarget(node){
    var href = node && node.getAttribute ? node.getAttribute('data-cms-preview-href') : '';
    if (!href) return false;
    window.location.href = href;
    return true;
  }

  function prepareCommerceFeedTabs(){
    Array.prototype.forEach.call(document.querySelectorAll('.capsule-tabs-wrap'), function(wrap){
      if (wrap.dataset.cmsMirrorFeedTabsReady) return;
      var tabs = Array.prototype.slice.call(wrap.querySelectorAll('.capsule-tabs-item-custom.FeedTabs-item'));
      var scroll = wrap.querySelector('.capsule-tabs-scroll');
      var left = wrap.querySelector('.capsule-tabs-arrow-left');
      var right = wrap.querySelector('.capsule-tabs-arrow-right');
      if (!tabs.length) return;
      wrap.dataset.cmsMirrorFeedTabsReady = '1';

      function setActive(tab){
        tabs.forEach(function(item){
          var active = item === tab;
          item.classList.toggle('FeedTabs-item-active', active);
          item.classList.toggle('capsule-tabs-item-active', active);
          item.classList.toggle('cms-mirror-mode-active', active);
          if (item.hasAttribute('data-cms-preview-mode')) {
            item.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
        });
      }

      function activate(tab, event){
        if (event) event.preventDefault();
        setActive(tab);
        if (navigatePreviewTarget(tab)) return;
        var mode = tab.getAttribute('data-cms-preview-mode');
        if (mode && scroll && scroll.scrollIntoView) {
          scroll.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }

      tabs.forEach(function(tab){
        tab.addEventListener('click', function(event){ activate(tab, event); });
        tab.addEventListener('keydown', function(event){
          if (event.key === 'Enter' || event.key === ' ') activate(tab, event);
        });
      });

      function move(amount, event){
        if (event) event.preventDefault();
        if (!scroll) return;
        var distance = Math.max(180, Math.round((scroll.clientWidth || 420) * 0.72));
        if (typeof scroll.scrollBy === 'function') scroll.scrollBy({ left: amount * distance, behavior: 'smooth' });
        else scroll.scrollLeft += amount * distance;
      }
      if (left) left.addEventListener('click', function(event){ move(-1, event); });
      if (right) right.addEventListener('click', function(event){ move(1, event); });
    });
  }
  prepareCommerceFeedTabs();

  function prepareMarquee(track){
    if (track.dataset.cmsMirrorMarqueeReady) return;
    track.dataset.cmsMirrorMarqueeReady = '1';
    var items = Array.prototype.slice.call(track.children);
    if (items.length < 2) return;
    items.forEach(function(item){ track.appendChild(item.cloneNode(true)); });
  }
  Array.prototype.forEach.call(document.querySelectorAll('.wb-marquee-items,.ewb-marquee-items'), prepareMarquee);

  document.addEventListener('click', function(event){
    var btn = closest(event.target, '.wb-ms-btn,.ewb-ms-btn,[id*="left-button"],[id*="right"],[id*="btn"]');
    if (!btn) return;
    var wrap = closest(btn, '.scroll,.clearfix') || btn.parentElement;
    if (!wrap) return;
    var marquee = wrap.querySelector('.wb-marquee,.ewb-marquee');
    if (!marquee) return;
    var amount = /left/i.test(btn.id || btn.className || '') ? -180 : 180;
    marquee.scrollBy({ left: amount, behavior: 'smooth' });
  });
})();
</script>`);
  return true;
}

function revealStaticMirrorContent(html) {
  const $ = cheerio.load(String(html || ''));
  let changed = revealHiddenMirrorHeader($);
  changed = stabilizeStaticDropdownMenus($) || changed;
  changed = stabilizeFixedTopOverlap($) || changed;
  changed = enhanceStaticMirrorInteractions($) || changed;
  $('.transitionLable').each((_, element) => {
    const node = $(element);
    if (node.hasClass('active')) return;
    node.addClass('active');
    changed = true;
  });
  $('.time > .day, .time > .month').each((_, element) => {
    const node = $(element);
    const text = node.text().replace(/\s+/g, ' ').trim();
    if (text.length <= 6 || node.hasClass(STATIC_TEXT_FIT_CLASS)) return;
    node.addClass(STATIC_TEXT_FIT_CLASS);
    changed = true;
  });
  if ($(`.${STATIC_TEXT_FIT_CLASS}`).length > 0 && !$(`style[${STATIC_TEXT_FIT_ATTRIBUTE}]`).length) {
    $('head').append(`<style ${STATIC_TEXT_FIT_ATTRIBUTE}>
.time > .day.${STATIC_TEXT_FIT_CLASS} {
  box-sizing: border-box !important;
  max-width: 100% !important;
  padding: 0 2px !important;
  overflow: hidden !important;
  font-size: 10px !important;
  font-weight: 400 !important;
  letter-spacing: -0.2px !important;
  text-overflow: ellipsis !important;
  white-space: nowrap !important;
}
.time > .month.${STATIC_TEXT_FIT_CLASS} {
  box-sizing: border-box !important;
  max-width: 100% !important;
  padding: 0 2px !important;
  overflow: hidden !important;
  font-size: 10px !important;
  font-weight: 400 !important;
  letter-spacing: -0.2px !important;
  text-overflow: ellipsis !important;
  white-space: nowrap !important;
}
</style>`);
    changed = true;
  }
  return changed ? documentWithDoctype($, html) : String(html || '');
}

function markMirrorBlocks(html, options = {}) {
  const maxBlocks = Math.min(Math.max(Number(options.maxBlocks) || MAX_MIRROR_BLOCKS, 1), MAX_MIRROR_BLOCKS);
  const $ = cheerio.load(String(html || ''));
  let count = 0;
  const used = new Set();
  const mark = (element, type) => {
    if (count >= maxBlocks || hasExcludedAncestor($, element)) return;
    const node = $(element);
    let id = blockId(type, element, count);
    let suffix = 2;
    while (used.has(id)) id = `${blockId(type, element, count)}-${suffix++}`;
    used.add(id);
    node.attr(BLOCK_ATTRIBUTE, id).attr(BLOCK_TYPE_ATTRIBUTE, type);
    count += 1;
  };

  const markDivTextNodes = (element) => {
    const directTextNodes = [...(element.children || [])].filter((child) => child.type === 'text');
    for (const textNode of directTextNodes) {
      if (count >= maxBlocks) return;
      const segment = splitTextWhitespace(textNode.data);
      if (!segment.text) continue;
      const wrapper = $('<span></span>')
        .attr(BLOCK_SOURCE_TAG_ATTRIBUTE, 'div')
        .text(segment.text);
      $(textNode).replaceWith(wrapper);
      if (segment.leading) wrapper.before(segment.leading);
      if (segment.trailing) wrapper.after(segment.trailing);
      mark(wrapper[0], 'text');
    }
  };

  $('body *').each((_, element) => {
    if (count >= maxBlocks) return false;
    const tag = String(element.name || '').toLowerCase();
    if (tag === 'video') {
      mark(element, 'video');
      return undefined;
    }
    if ($(element).parents('video').length > 0) return undefined;
    if (tag === 'img') {
      mark(element, 'image');
      return undefined;
    }
    if (!TEXT_TAGS.has(tag)) return undefined;
    if (tag === 'div' && $(element).children().length > 0) {
      markDivTextNodes(element);
      return undefined;
    }
    if ($(element).children().length > 0) return undefined;
    if (!$(element).text().replace(/\s+/g, ' ').trim()) return undefined;
    mark(element, 'text');
    return undefined;
  });
  return documentWithDoctype($, html);
}

function parseMirrorBlocks(html) {
  const $ = cheerio.load(String(html || ''));
  const blocks = [];
  $(`[${BLOCK_ATTRIBUTE}]`).slice(0, MAX_MIRROR_BLOCKS).each((_, element) => {
    const node = $(element);
    const id = String(node.attr(BLOCK_ATTRIBUTE) || '');
    const markedType = String(node.attr(BLOCK_TYPE_ATTRIBUTE) || '');
    const type = markedType === 'video' || element.name === 'video'
      ? 'video'
      : markedType === 'image' || element.name === 'img' ? 'image' : 'text';
    if (!BLOCK_ID_PATTERN.test(id)) return;
    const original = type === 'image'
      ? String(node.attr('src') || '')
      : type === 'video'
        ? String(node.attr('src') || node.find('source[src]').first().attr('src') || '')
        : node.text();
    blocks.push(type === 'image'
      ? {
        id, type, tag: 'img', original, value: original,
        src: original, originalSrc: original, imageUrl: original, mediaId: null,
        alt: String(node.attr('alt') || ''),
      }
      : type === 'video'
        ? {
          id, type, tag: 'video', original, value: original,
          src: original, originalSrc: original, videoUrl: original, mediaId: null,
          poster: String(node.attr('poster') || ''),
          originalPoster: String(node.attr('poster') || ''),
        }
        : (() => {
          const link = node.is('a') ? node : node.closest('a');
          return {
          id,
          type,
          tag: String(node.attr(BLOCK_SOURCE_TAG_ATTRIBUTE) || element.name || ''),
          original,
          value: original,
          text: original,
          linkUrl: String(link.attr('href') || ''),
          linkLabelKey: link.length ? linkLabelKey(original) : '',
          };
        })());
  });
  return blocks;
}

function parseOverrideInput(input) {
  if (input === undefined || input === null || input === '') return {};
  if (typeof input === 'string') {
    try { return JSON.parse(input); } catch { throw new TypeError('镜像覆盖数据不是有效 JSON'); }
  }
  if (typeof input === 'object' && !Array.isArray(input)) return input;
  throw new TypeError('镜像覆盖数据必须是 JSON 对象');
}

function normalizeHttpUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return assertPublicHttpUrl(url).href;
  } catch { return ''; }
}

function normalizeMirrorOverrides(input, options = {}) {
  const raw = parseOverrideInput(input);
  const blocks = options.blocks || parseMirrorBlocks(options.snapshotHtml || '');
  const blockMap = new Map(blocks.map((block) => [block.id, block]));
  const mediaMap = new Map((options.media || []).map((item) => [Number(item.id), item]));
  const normalized = {};
  for (const [id, value] of Object.entries(raw).slice(0, MAX_MIRROR_BLOCKS)) {
    const block = blockMap.get(id);
    if (!block || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (block.type === 'text') {
      const text = String(value.text ?? value.value ?? '').slice(0, MAX_TEXT_LENGTH);
      normalized[id] = { type: 'text', text };
      continue;
    }
    const mediaId = Number.parseInt(value.mediaId, 10);
    if (Number.isInteger(mediaId)) {
      const media = mediaMap.get(mediaId);
      if (!media
        || (options.siteId && media.siteId !== options.siteId)
        || !String(media.mimeType || '').startsWith(`${block.type}/`)) {
        throw new TypeError(`${block.type === 'video' ? '视频' : '图片'}块 ${id} 引用的 CMS 媒体无效`);
      }
      normalized[id] = { type: block.type, mediaId };
      continue;
    }
    const url = normalizeHttpUrl(block.type === 'video'
      ? value.videoUrl ?? value.url ?? value.value
      : value.url ?? value.imageUrl ?? value.src ?? value.value);
    if (!url) {
      throw new TypeError(`${block.type === 'video' ? '视频' : '图片'}块 ${id} 只允许 HTTP(S) 地址或 CMS 媒体 ID`);
    }
    normalized[id] = { type: block.type, url };
  }
  return normalized;
}

function applyMirrorOverrides(html, input, options = {}) {
  const overrides = parseOverrideInput(input);
  if (!Object.keys(overrides).length) return String(html || '');
  const $ = cheerio.load(String(html || ''));
  let changed = false;
  for (const [id, override] of Object.entries(overrides).slice(0, MAX_MIRROR_BLOCKS)) {
    if (!override || typeof override !== 'object') continue;
    if (!BLOCK_ID_PATTERN.test(id)) continue;
    const node = $(`[${BLOCK_ATTRIBUTE}="${id}"]`).first();
    if (!node.length) continue;
    if (override.type === 'text' && options.phase !== 'media') {
      node.text(String(override.text ?? '').slice(0, MAX_TEXT_LENGTH));
      changed = true;
    } else if ((override.type === 'image' && node.is('img'))
      || (override.type === 'video' && node.is('video'))) {
      if (override.mediaId && options.phase !== 'remote') {
        const src = options.resolveMediaUrl?.(Number(override.mediaId), override.type);
        if (src) {
          node.attr('src', src).removeAttr('srcset');
          if (override.type === 'video') node.find('source').remove();
          changed = true;
        }
      } else if (override.url && options.phase !== 'media') {
        const src = normalizeHttpUrl(override.url);
        if (src) {
          node.attr('src', src).removeAttr('srcset');
          if (override.type === 'video') node.find('source').remove();
          changed = true;
        }
      }
    }
  }
  return changed ? documentWithDoctype($, html) : String(html || '');
}

function normalizeSourceUrl(value, baseUrl = '') {
  try {
    const url = new URL(String(value || ''), baseUrl || undefined);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.href;
  } catch { return ''; }
}

function rewriteMirrorContentLinks(html, options = {}) {
  const $ = cheerio.load(String(html || ''));
  const prefix = String(options.prefix || '');
  const homeContentId = Number(options.homeContentId) || null;
  const sourceMap = new Map();
  for (const content of options.contents || []) {
    const key = normalizeSourceUrl(content.sourceUrl);
    if (!key || sourceMap.has(key)) continue;
    sourceMap.set(key, content.id === homeContentId
      ? `${prefix}index.html`
      : `${prefix}contents/${content.slug}.html`);
  }
  if (!sourceMap.size) return String(html || '');
  let changed = false;
  $('a[href]').each((_, element) => {
    const node = $(element);
    const original = String(node.attr('href') || '');
    const key = normalizeSourceUrl(original, options.baseUrl);
    const target = sourceMap.get(key);
    if (!target) return;
    let hash = '';
    try { hash = new URL(original, options.baseUrl || undefined).hash; } catch {}
    node.attr('href', `${target}${hash}`);
    changed = true;
  });
  return changed ? documentWithDoctype($, html) : String(html || '');
}

module.exports = {
  MAX_MIRROR_BLOCKS,
  markMirrorBlocks,
  parseMirrorBlocks,
  normalizeMirrorOverrides,
  applyMirrorOverrides,
  annotateMirrorLinkLabels,
  applyLinkLabelRules,
  normalizeLinkLabelText,
  linkLabelKey,
  enhanceStaticMirrorInteractions,
  revealStaticMirrorContent,
  rewriteMirrorContentLinks,
  normalizeSourceUrl,
};
