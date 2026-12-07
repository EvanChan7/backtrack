/* ============================================================
   views/stats.js — 达标统计视图
   ------------------------------------------------------------
   三块内容，全部围绕「建仓价（建仓日收盘价，可在设置里设为 D0/D1/D2）」这一个基准：
       1. 概览：平均收盘累计 / 胜率 / 平均最高累计 / 平均最大回撤
       2. 极值：当前分组里最好与最差的那只
       3. 正向达标（D2/D3/D5/D10/D15 涨过 2/5/10/15/20%）、
          反向达标（跌过同样的门槛）、D2 盘中最高涨幅六档

   统计页与底部「分组」按钮解耦：它自己维护 viewGroupId，
   在页面上左右滑动即可切换分组查看数据，不改全局 activeGroupId。

   切页用真正的横向轨道：所有分组页一次性并排渲染在 .stats-track 里，
   跟手时轨道整体位移 —— 右边一定有相邻页的卡片真实滑入，
   而不是「淡出→换数据→淡入」那种中间空白的假翻页。
   分页指示器挂在轨道外的 .stats-shell 上，与眉题同一行，切页时不跟着走。

   档位卡可点：点开一档，从底部升起这一档的明细列表，
   看清「到底是谁达标了」，行内点进详情抽屉。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var quote = BT.quote;
    var store = BT.store;
    var core = BT.statsCore;

    var container = function () { return util.el('appContent'); };

    var viewGroupId = '';      // 统计页当前查看的分组（独立于 activeGroupId）
    var trackEl = null;        // 横向轨道（承载位移）
    var pagerEl = null;        // 分页指示器（轨道外，固定不动）
    var bound = false;

    /* ---------------- 数据源 ---------------- */
    function visibleGroups() { return store.groups(); }

    function groupList() {
        var list = visibleGroups();
        return list.length ? list : [{ id: '', name: '当前分组' }];
    }

    function indexOfGroup(gid) {
        var list = groupList();
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === gid) return i;
        }
        return 0;
    }

    function groupById(gid) {
        var list = groupList();
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === gid) return list[i];
        }
        return list[0];
    }

    function stocksOf(gid) {
        return store.groupStocks(gid);
    }

    /* ---------------- 分页指示器 ---------------- */
    function dotsHtml(list, idx) {
        var dots = '';
        for (var i = 0; i < list.length; i++) {
            dots += '<button type="button" class="pg-dot' + (i === idx ? ' is-active' : '') + '"'
                + ' data-i="' + i + '"'
                + ' aria-label="查看分组：' + util.escapeHTML(list[i].name) + '"'
                + ' aria-current="' + (i === idx ? 'true' : 'false') + '"></button>';
        }
        return '<div class="stats-pager" aria-label="左右滑动或点击切换分组，共 ' + list.length + ' 个分组">'
            + dots + '</div>';
    }

    /** 只切换高亮 class，不重建 DOM —— 胶囊宽度的补间才不会断 */
    function updatePager(index) {
        if (!pagerEl) return;
        var dots = pagerEl.querySelectorAll('.pg-dot');
        for (var i = 0; i < dots.length; i++) {
            dots[i].classList.toggle('is-active', i === index);
            dots[i].setAttribute('aria-current', i === index ? 'true' : 'false');
        }
    }

    /* ---------------- 概览格 ---------------- */
    function kpiHtml(label, value, sub, tone) {
        return '<div class="kpi-card">'
            + '<span class="kpi-label">' + label + '</span>'
            + '<span class="kpi-value ' + tone + '">' + value + '</span>'
            + '<span class="kpi-sub">' + sub + '</span>'
            + '</div>';
    }

    function overviewHtml(summary) {
        var rate = summary.winRate === null ? util.NO_DATA : Math.round(summary.winRate) + '%';

        return '<section class="stats-section">'
            + '<header class="stats-section-head">'
            + '<h3 class="stats-section-title">组合概览</h3>'
            + '<span class="stats-section-desc">以建仓价为基准</span>'
            + '<span class="stats-section-count">' + summary.tracked + ' / ' + summary.total + ' 只已建仓</span>'
            + '</header>'
            + '<div class="stats-grid stats-grid--kpi">'
            + kpiHtml('平均累计', util.formatPercent(summary.avgCumulative),
                '已建仓标的的等权平均', quote.trendClass(summary.avgCumulative))
            + kpiHtml('胜率', rate,
                summary.winners + ' 盈 · ' + summary.losers + ' 亏', 'neutral')
            + kpiHtml('平均最高累计', util.formatPercent(summary.avgHighCum),
                '每日最高%相加', quote.trendClass(summary.avgHighCum))
            + kpiHtml('平均最大回撤', util.formatPercent(summary.avgDrawdown),
                '持有期最低点的平均', quote.trendClass(summary.avgDrawdown))
            + '</div>'
            + extHtml(summary)
            + '</section>';
    }

    /* ---------------- 极值：最好 / 最差 ---------------- */
    function extRow(tag, item) {
        return '<div class="ext-row">'
            + '<span class="ext-tag">' + tag + '</span>'
            + '<span class="ext-name">' + util.escapeHTML(item.stock.name || '未命名标的') + '</span>'
            + '<span class="ext-val ' + quote.trendClass(item.gain) + '">' + util.formatPercent(item.gain) + '</span>'
            + '</div>';
    }

    function extHtml(summary) {
        if (!summary.best) return '';
        var rows = summary.tracked > 1
            ? extRow('最佳', summary.best) + extRow('最差', summary.worst)
            : extRow('最佳', summary.best);
        return '<div class="ext-card">' + rows + '</div>';
    }

    /* ---------------- 档位卡 ---------------- */
    function cardHtml(level, tally) {
        var rate = tally.rate;
        var width = rate === null ? 0 : Math.max(rate > 0 ? 1.5 : 0, Math.min(100, rate));
        var rateText = rate === null ? util.NO_DATA : Math.round(rate) + '%';
        var dim = tally.count ? '' : ' is-zero';

        return '<button type="button" class="level-card is-' + level.family + dim + '"'
            + ' data-id="' + util.escapeHTML(level.id) + '"'
            + (tally.count ? '' : ' disabled')
            + ' aria-label="' + util.escapeHTML(level.key + ' ' + level.rule + '，'
                + tally.count + ' 只达标，样本 ' + tally.sample + ' 只，点击查看明细') + '">'
            + '<span class="level-head">'
            + '<span class="level-key">' + util.escapeHTML(level.key) + '</span>'
            + '<span class="level-rule">' + util.escapeHTML(level.rule) + '</span>'
            + '</span>'
            + '<span class="level-figure">'
            + '<span class="level-num">' + tally.count + '</span>'
            + '<span class="level-rate">'
            + '<span class="level-rate-val">' + rateText + '</span>'
            + '<span class="level-rate-sample">样本 ' + tally.sample + '</span>'
            + '</span>'
            + '</span>'
            + '<span class="level-bar"><span class="level-bar-fill" style="width:' + width.toFixed(1) + '%"></span></span>'
            + '</button>';
    }

    /* 「盘中最高」区块的标题与说明跟着建仓日设置走：
       建仓 D1 → 次日 D2；建仓 D2 → 次日 D3。 */
    function highSectionMeta() {
        var entryDay = quote.entryDayIndex();
        var nextDay = entryDay + 1;
        return {
            family: 'high',
            title: '次日盘中最高',
            desc: '建仓日 D' + entryDay + ' 的次日 D' + nextDay + '，最高价相对建仓价',
            dot: 'is-high'
        };
    }

    function sections() {
        return [
            { family: 'up', title: '正向达标', desc: '收盘涨幅超过门槛', dot: '' },
            { family: 'down', title: '反向达标', desc: '收盘跌幅超过门槛', dot: 'is-down' },
            highSectionMeta()
        ];
    }
    function sectionHtml(section, stocks) {
        var family = section.family;
        var levels = core.levelsFor(family);

        return '<section class="stats-section">'
            + '<header class="stats-section-head">'
            + '<span class="stats-dot' + (section.dot ? ' ' + section.dot : '') + '" aria-hidden="true"></span>'
            + '<h3 class="stats-section-title">' + section.title + '</h3>'
            + '<span class="stats-section-desc">' + section.desc + '</span>'
            + '</header>'
            + '<div class="stats-grid stats-grid--levels">'
            + levels.map(function (level) {
                return cardHtml(level, core.tallyOf(stocks, level));
            }).join('')
            + '</div>'
            + '</section>';
    }

    /* ---------------- 单页 ---------------- */
    function pageHtml(group) {
        var stocks = stocksOf(group.id);
        var groupName = group ? group.name : '当前分组';

        var head = '<header class="view-head">'
            + '<p class="view-eyebrow">当前分组 · ' + util.escapeHTML(groupName) + '</p>'
            + '<div class="view-title-row">'
            + '<h2 class="view-title">达标统计</h2>'
            + '<span class="view-count">' + stocks.length + '</span>'
            + '</div>'
            + '</header>';

        var content = !stocks.length
            ? '<div class="empty-card fav-empty">'
                + '<div class="empty-title">「' + util.escapeHTML(groupName) + '」还没有可以统计的标的</div>'
                + '<div class="empty-desc">录入标的并同步行情后，这里会按 D2 / D3 / D5 / D10 / D15 统计涨跌达标情况</div>'
                + '</div>'
            : overviewHtml(core.summaryOf(stocks))
            + sections().map(function (section) {
                return sectionHtml(section, stocks);
            }).join('');

        return '<section class="stats-page" data-gid="' + util.escapeHTML(group.id) + '">'
            + head + content + '</section>';
    }

    /* ---------------- 渲染 ---------------- */
    function render() {
        /* 口径：建仓价 = 建仓日（设置里 D0/D1/D2，默认 D1）收盘价，追踪到 D15 截止。
           档位卡百分比 = 达标只数 ÷ 样本；样本是已走到该天且有真实收盘价的股票。
           重渲染时收掉明细面板，避免它挂着上一个分组的数据。 */
        if (BT.levelSheet) BT.levelSheet.close();

        /* 首次进入或分组被删时，把视图定位到当前全局分组 */
        if (!viewGroupId || !store.groupById(viewGroupId)) {
            viewGroupId = store.activeGroupId();
        }

        var list = groupList();
        var idx = indexOfGroup(viewGroupId);
        var pages = list.map(pageHtml).join('');

        /* 轨道一次性铺开所有分组页：滑动时相邻页真实存在，右边不会再空一块。
           指示器放在轨道外，位移只作用于 .stats-track，它不会被带走。 */
        container().innerHTML = '<div class="stats-shell">'
            + '<div class="stats-track">'
            + pages
            + '</div>'
            + dotsHtml(list, idx)
            + '</div>';

        trackEl = container().querySelector('.stats-track');
        pagerEl = container().querySelector('.stats-pager');
        setTrack(idx, 0, false);
    }

    /* ---------------- 横向切页 ---------------- */
    var swipe = null;
    var SWIPE_THRESHOLD = 0.18;   // 超过页宽 18% 或速度够快就切页

    function pageWidth() {
        /* 必须用 shell 的实际宽度：容器 clientWidth 含左右 padding，
           拿它当页宽会逐页累积偏移，切到后面几页时卡片对不齐 */
        var shell = trackEl && trackEl.parentElement;
        return (shell && shell.clientWidth) || container().clientWidth || window.innerWidth;
    }

    /** 一页的步进宽度：页宽 + 页间距。gap 从样式读取，避免与 CSS 写两份 */
    function pageStep() {
        var width = pageWidth();
        var gap = 0;
        if (trackEl && window.getComputedStyle) {
            gap = parseFloat(window.getComputedStyle(trackEl).columnGap) || 0;
        }
        return width + gap;
    }

    /** 位移轨道：按「页宽 + 间距」算像素，跟手时叠加偏移 */
    function setTrack(index, dx, animate) {
        if (!trackEl) return;
        trackEl.classList.toggle('is-snapping', !!animate);
        var x = -index * pageStep() + (dx || 0);
        trackEl.style.transform = 'translate3d(' + x.toFixed(1) + 'px,0,0)';
    }

    /** 切到某一页：只动 transform + 高亮，不重建 DOM（否则胶囊补间会断、内容会闪） */
    function goTo(index, animate) {
        var list = groupList();
        if (index < 0 || index >= list.length) return;
        viewGroupId = list[index].id;
        setTrack(index, 0, animate);
        updatePager(index);
        if (BT.levelSheet) BT.levelSheet.close();
    }

    function onPointerDown(event) {
        if (BT.app && BT.app.activeTab && BT.app.activeTab() !== 'stats') return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        /* 指示器上的点按交给 click 处理；明细浮层的手势不抢 */
        if (event.target.closest('.stats-pager, .sheet-panel, .stats-sheet-panel')) return;
        if (!container().querySelector('.stats-shell')) return;

        swipe = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            dx: 0,
            index: indexOfGroup(viewGroupId),
            axis: null,
            at: Date.now()
        };
    }

    function onPointerMove(event) {
        if (!swipe || event.pointerId !== swipe.pointerId) return;
        var dx = event.clientX - swipe.startX;
        var dy = event.clientY - swipe.startY;

        if (!swipe.axis) {
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            if (Math.abs(dy) >= Math.abs(dx)) { swipe = null; return; }  // 纵向滚动让给浏览器
            swipe.axis = 'x';
        }
        event.preventDefault();

        /* 到边加阻尼，手感更像原生分页 */
        var n = groupList().length;
        if ((swipe.index === 0 && dx > 0) || (swipe.index === n - 1 && dx < 0)) dx *= 0.32;
        swipe.dx = dx;
        setTrack(swipe.index, dx, false);
    }

    function onPointerUp(event) {
        if (!swipe) return;
        var state = swipe;
        swipe = null;
        if (state.axis !== 'x') return;

        var w = pageWidth();
        var elapsed = Math.max(1, Date.now() - state.at);
        var speed = Math.abs(state.dx) / elapsed;      // px/ms
        var shouldSwitch = Math.abs(state.dx) > w * SWIPE_THRESHOLD
            || (speed > 0.35 && Math.abs(state.dx) > 30);
        var next = state.index + (state.dx < 0 ? 1 : -1);

        if (!shouldSwitch || next < 0 || next >= groupList().length) {
            setTrack(state.index, 0, true);   // 不够就回弹
            return;
        }
        goTo(next, true);
    }

    function teardown() {
        if (BT.levelSheet) BT.levelSheet.close();
        swipe = null;
    }

    function openLevel(button) {
        if (!button || button.disabled || !BT.levelSheet) return;
        var level = core.levelById(button.dataset.id);
        if (!level) return;
        /* 卡片可能属于相邻页（滑动中露出来的），按它自己那一页的分组取数 */
        var page = button.closest('.stats-page');
        var gid = page ? page.dataset.gid : viewGroupId;
        BT.levelSheet.open(level, stocksOf(gid));
    }

    function bindEvents() {
        if (bound) return;
        bound = true;

        container().addEventListener('click', function (event) {
            var dot = event.target.closest ? event.target.closest('.pg-dot') : null;
            if (dot) { goTo(Number(dot.dataset.i), true); return; }
            var card = event.target.closest ? event.target.closest('.level-card') : null;
            if (card) openLevel(card);
        });

        container().addEventListener('pointerdown', onPointerDown);
        document.addEventListener('pointermove', onPointerMove, { passive: false });
        document.addEventListener('pointerup', onPointerUp);
        document.addEventListener('pointercancel', onPointerUp);
        /* 视口宽度变了，页宽跟着变，重算轨道位移才不会错位 */
        window.addEventListener('resize', function () {
            if (trackEl && BT.app && BT.app.activeTab && BT.app.activeTab() === 'stats') {
                setTrack(indexOfGroup(viewGroupId), 0, false);
            }
        });
    }

    BT.stats = {
        render: render,
        teardown: teardown,
        bindEvents: bindEvents
    };
})(window.BT);
