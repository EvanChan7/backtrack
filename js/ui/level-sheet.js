/* ============================================================
   ui/level-sheet.js — 达标明细面板（底部升起）
   ------------------------------------------------------------
   统计页的档位卡回答「这一档有几只」，点开这里回答「是哪几只」。
   设计约束：
     · 从底部升起，和动作面板 / 日期滚轮共用同一套进出场曲线
     · 头部复刻档位卡的视觉（同色纯色标签 + 门槛文案 + 命中/样本）
     · 列表只读不选：点一行直接进详情抽屉，不在这里做任何操作
     · 单行 = 名称 + 代码/推荐日 + 当天涨幅，涨幅按涨红跌绿
   DOM 只创建一次，之后复用；关闭后隐藏，不占位。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var core = BT.statsCore;

    var root = null;
    var badgeEl = null;
    var titleEl = null;
    var subEl = null;
    var listEl = null;
    var hideTimer = null;
    var opened = false;
    var PAGE_SIZE = 100;
    var hitCache = [];
    var visibleHitCount = 0;

    function ensureBuilt() {
        if (root) return;

        root = document.createElement('div');
        root.className = 'stats-sheet';
        root.hidden = true;
        root.innerHTML =
            '<div class="stats-sheet-mask"></div>'
            + '<div class="stats-sheet-panel" role="dialog" aria-modal="true" aria-labelledby="statsSheetTitle">'
            + '<div class="stats-sheet-head">'
            + '<span class="stats-sheet-badge"></span>'
            + '<span class="stats-sheet-titles">'
            + '<span class="stats-sheet-title" id="statsSheetTitle">—</span>'
            + '<span class="stats-sheet-sub"></span>'
            + '</span>'
            + '</div>'
            + '<div class="stats-sheet-list"></div>'
            + '<button class="stats-sheet-close" type="button">关闭</button>'
            + '</div>';
        document.body.appendChild(root);

        badgeEl = root.querySelector('.stats-sheet-badge');
        titleEl = root.querySelector('.stats-sheet-title');
        subEl = root.querySelector('.stats-sheet-sub');
        listEl = root.querySelector('.stats-sheet-list');

        root.querySelector('.stats-sheet-mask').addEventListener('click', close);
        root.querySelector('.stats-sheet-close').addEventListener('click', close);

        listEl.addEventListener('click', function (event) {
            var more = event.target.closest('.level-more');
            if (more) {
                visibleHitCount = Math.min(visibleHitCount + PAGE_SIZE, hitCache.length);
                renderHits();
                return;
            }
            var row = event.target.closest('.stats-sheet-row');
            if (!row) return;
            var stockId = row.dataset.stock;
            close();
            // 面板收起的同一帧里打开抽屉：两个浮层不会叠在一起，
            // 也不会因为先关后开而闪一下空白页
            if (stockId && BT.drawer) BT.drawer.open(stockId);
        });
    }

    /** 一行：名称在上、代码与推荐日在下的两组文字，右侧是当天涨幅 */
    function rowHtml(stock, level, gain) {
        var code = stock.code ? util.escapeHTML(stock.code) : '--';
        var date = stock.recDate ? ' · ' + util.escapeHTML(stock.recDate.slice(5)) : '';
        return '<button class="stats-sheet-row" type="button" data-stock="' + util.escapeHTML(stock.id) + '">'
            + '<span class="ssr-main">'
            + '<span class="ssr-name">' + util.escapeHTML(stock.name || '未命名标的') + '</span>'
            + '<span class="ssr-meta">' + code + date + '</span>'
            + '</span>'
            + '<span class="ssr-gain ' + BT.quote.trendClass(gain) + '">' + util.formatPercent(gain) + '</span>'
            + '</button>';
    }

    function renderHits() {
        var visible = hitCache.slice(0, visibleHitCount);
        listEl.innerHTML = visible.length
            ? visible.map(function (item) { return rowHtml(item.stock, currentLevel, item.gain); }).join('')
            : '<p class="stats-sheet-empty">这一档还没有达标的标的</p>';

        if (visibleHitCount < hitCache.length) {
            var label = '加载更多 · 已显示 ' + visibleHitCount + ' / ' + hitCache.length;
            listEl.insertAdjacentHTML('beforeend', '<button class="list-more level-more" type="button" aria-label="'
                + label + '">' + label + '</button>');
        }
    }

    var currentLevel = null;

    /**
     * @param {Object} level   core/stats.js 里的档位对象（含 key / family / rule / day）
     * @param {Array}  stocks  当前分组的全部标的（这里只负责筛选）
     */
    function open(level, stocks) {
        ensureBuilt();
        if (!level) return;

        var list = Array.isArray(stocks) ? stocks : [];
        var hits = [];
        var sample = 0;

        list.forEach(function (stock) {
            /* 按档位自己的口径取数：收盘维度看收盘涨幅，盘中维度看当天最高涨幅 */
            var gain = core.metricGain(stock, level);
            if (gain === null) return;
            sample++;
            if (core.reached(level, gain)) hits.push({ stock: stock, gain: gain });
        });

        /* 正向按涨幅从高到低，反向按跌幅从深到浅：
           两种顺序都是「最该先看的那只排第一」 */
        hits.sort(function (a, b) {
            return level.family === 'down' ? a.gain - b.gain : b.gain - a.gain;
        });

        /* 盘中维度的六张卡 key 都是 D2，用门槛当徽标才不会重样 */
        var isHigh = level.family === 'high';
        badgeEl.className = 'stats-sheet-badge ' + (isHigh ? 'lv-high' : 'lv-' + level.key);
        badgeEl.textContent = isHigh ? level.badge : level.key;
        titleEl.textContent = (level.family === 'down' ? '反向达标 · '
            : isHigh ? 'D2 盘中最高 · ' : '正向达标 · ')
            + (isHigh ? level.badge : level.key);
        subEl.textContent = level.rule + ' · 达标 ' + hits.length + ' / 样本 ' + sample + ' 只'
            + (list.length > sample ? ' · 全组 ' + list.length : '');

        hitCache = hits;
        currentLevel = level;
        visibleHitCount = Math.min(PAGE_SIZE, hitCache.length);
        renderHits();

        clearTimeout(hideTimer);
        root.hidden = false;
        opened = true;
        document.body.classList.add('sheet-open');
        if (util.repositionToast) util.repositionToast();

        requestAnimationFrame(function () {
            if (opened) root.classList.add('active');
        });
    }

    function close() {
        if (!root || !opened) return;
        opened = false;
        document.body.classList.remove('sheet-open');
        root.classList.remove('active');
        clearTimeout(hideTimer);
        hideTimer = setTimeout(function () {
            if (!opened) root.hidden = true;
        }, 320);
    }

    BT.levelSheet = {
        open: open,
        close: close,
        isOpen: function () { return !!opened; }
    };
})(window.BT);
