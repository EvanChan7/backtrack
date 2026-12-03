/* ============================================================
   views/stats.js — 达标统计视图 + 达标明细面板
   ------------------------------------------------------------
   统计当前分组全部标的在 D3 / D5 / D10 / D15 的收盘累计达标数；
   点卡片展开该档位的完整股票清单。计算全部来自 core/stats.js。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var quote = BT.quote;
    var store = BT.store;
    var core = BT.statsCore;

    var sheet = null;
    var listEl = null;
    var titleEl = null;
    var subEl = null;
    var bound = false;
    var opened = false;
    var hideTimer = null;

    function container() { return util.el('appContent'); }

    /** 当前分组的全部标的（收藏组走引用，统一用 activeStocks 取） */
    function allStocks() {
        return store.activeStocks().map(function (stock) {
            return { stock: stock, date: stock.recDate || '' };
        });
    }

    function cardHtml(level, count) {
        return '<button class="stat-card' + (count ? '' : ' is-zero') + '" type="button"'
            + ' data-level="' + util.escapeHTML(level.key) + '"'
            + ' aria-label="查看 ' + util.escapeHTML(level.key) + ' 达标的 ' + count + ' 只股票">'
            /* 刊头一行：档位 + 口径说明 + 箭头，说明跟档位同一条基线，
               把整张卡的高度压到「一行小字 + 一个大数字」，中间不再留空band。 */
            + '<span class="stat-card-head">'
            + '<span class="stat-kicker">' + util.escapeHTML(level.key) + '</span>'
            + '<span class="stat-rule">' + util.escapeHTML(level.range + ' ' + level.rule) + '</span>'
            + '<svg class="icon stat-arrow" aria-hidden="true"><use href="#i-chevron-right"></use></svg>'
            + '</span>'
            + '<span class="stat-figure">'
            /* 单位写进同一个行盒里（不是并列 flex 项）：
               数字和「只」自动共用一条基线，不同字体族也不会错位。 */
            + '<span class="stat-num">' + count + '<span class="stat-unit">只</span></span>'
            + '</span>'
            + '</button>';
    }

    function render() {
        var items = allStocks();
        var stocks = items.map(function (item) { return item.stock; });
        var counts = core.countsOf(stocks);
        var group = store.activeGroup();
        var groupName = group ? group.name : '当前分组';

        container().innerHTML =
            '<div class="stats-view">'
            + '<header class="view-head">'
            + '<p class="view-eyebrow">当前分组 · ' + util.escapeHTML(groupName) + '</p>'
            + '<div class="view-title-row">'
            + '<h2 class="view-title">达标统计</h2>'
            + '<span class="view-count">' + items.length
            + '<span class="view-count-unit">只</span></span>'
            + '</div>'
            + '</header>'
            + '<div class="stats-cards">'
            + core.LEVELS.map(function (level) { return cardHtml(level, counts[level.key]); }).join('')
            + '</div>'
            + '<p class="stats-note">以推荐日（D0）收盘价为基准；只有走到对应天数且真实收盘涨幅超过门槛的股票才会计入。</p>'
            + '</div>';
    }

    function teardown() { close(); }

    /* ---------------- 达标明细面板 ---------------- */
    function ensureSheet() {
        if (sheet) return;
        sheet = document.createElement('div');
        sheet.className = 'stats-sheet';
        sheet.id = 'statsSheet';
        sheet.hidden = true;
        sheet.innerHTML =
            '<div class="stats-sheet-mask"></div>'
            + '<div class="stats-sheet-panel" role="dialog" aria-modal="true" aria-label="达标股票明细">'
            + '<div class="stats-sheet-head">'
            + '<div class="stats-sheet-heading">'
            + '<div class="stats-sheet-title"></div>'
            + '<div class="stats-sheet-sub"></div>'
            + '</div>'
            + '<button class="stats-sheet-close" type="button" aria-label="关闭明细">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button>'
            + '</div>'
            + '<div class="stats-sheet-list"></div>'
            + '</div>';
        document.body.appendChild(sheet);

        titleEl = sheet.querySelector('.stats-sheet-title');
        subEl = sheet.querySelector('.stats-sheet-sub');
        listEl = sheet.querySelector('.stats-sheet-list');

        sheet.querySelector('.stats-sheet-mask').addEventListener('click', close);
        sheet.querySelector('.stats-sheet-close').addEventListener('click', close);
    }

    function levelChipHtml(level, current) {
        return '<span class="stat-chip' + (current ? ' is-current' : '') + '">'
            + '<span class="stat-chip-key">' + util.escapeHTML(level.key) + '</span>'
            + '<span class="stat-chip-val ' + util.escapeHTML(quote.trendClass(level.gain)) + '">'
            + util.formatPercent(level.gain) + '</span>'
            + '</span>';
    }

    function rowHtml(item, key) {
        var stock = item.stock;
        return '<div class="stat-detail-row">'
            + '<div class="stat-detail-main">'
            + '<div class="stat-detail-name">' + util.escapeHTML(stock.name || '未命名标的') + '</div>'
            + '<div class="stat-detail-meta">' + util.escapeHTML(stock.code || '--')
            + ' · 推荐 ' + util.escapeHTML(item.date) + '</div>'
            + '</div>'
            + '<div class="stat-detail-gain ' + util.escapeHTML(quote.trendClass(item.gain)) + '">'
            + util.formatPercent(item.gain) + '</div>'
            + '<div class="stat-chips">'
            + item.levels.map(function (level) { return levelChipHtml(level, level.key === key); }).join('')
            + '</div>'
            + '</div>';
    }

    function openLevel(key) {
        ensureSheet();
        var detail = core.detailOf(allStocks(), key);
        if (!detail.level) return;

        titleEl.textContent = detail.level.key + ' 达标股票';
        subEl.textContent = detail.level.range + ' ' + detail.level.rule + ' · 共 ' + detail.items.length + ' 只';

        listEl.innerHTML = detail.items.length
            ? detail.items.map(function (item) { return rowHtml(item, key); }).join('')
            : '<div class="stats-empty">还没有股票达到这一档。</div>';

        clearTimeout(hideTimer);
        sheet.hidden = false;
        opened = true;
        requestAnimationFrame(function () {
            if (opened) sheet.classList.add('active');
        });
    }

    function close() {
        if (!sheet || !opened) return;
        opened = false;
        sheet.classList.remove('active');
        clearTimeout(hideTimer);
        hideTimer = setTimeout(function () {
            if (!opened) sheet.hidden = true;
        }, 320);
    }

    function isOpen() { return !!opened; }

    function bindEvents() {
        if (bound) return;
        bound = true;

        container().addEventListener('click', function (event) {
            var card = event.target.closest('.stat-card');
            if (card) openLevel(card.dataset.level);
        });

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && opened) close();
        });
    }

    BT.stats = {
        render: render,
        teardown: teardown,
        openLevel: openLevel,
        close: close,
        isOpen: isOpen,
        bindEvents: bindEvents
    };
})(window.BT);
