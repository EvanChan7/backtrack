/* ============================================================
   views/feed.js — 每日批次流（无限滚动 + 单开手风琴）
   ------------------------------------------------------------
   每张卡片 = 一个推荐日：卡头是日期与整卡收益，卡身是当天标的。
   同一时刻只展开一张，展开新的会自动收起旧的（最新那张默认展开）。
   点击行的事件通过委托交给 drawer。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var quote = BT.quote;
    var store = BT.store;
    var statsCore = BT.statsCore;

    var PAGE_SIZE = 5;

    var cursor = 0;          // 下一条待渲染的日期索引
    var loading = false;
    var hasMore = true;
    var observer = null;
    var expandedDate = null; // 当前展开的日期（空串 = 全部收起）
    var syncing = Object.create(null);   // stockId -> true，避免重复排队
    var favSortKey = 'cumulative';       // 收藏排序字段：cumulative / today
    var favSortDir = -1;                 // -1 降序，1 升序

    function scroller() { return util.el('appContent'); }

    /* ---------------- 列表骨架 ---------------- */
    function renderShell() {
        scroller().innerHTML =
            '<div id="feedList"></div>' +
            '<div id="feedSentinel" class="feed-sentinel"></div>' +
            '<div class="loading-more" id="loadingIndicator" hidden>已到最早记录</div>';
    }

    /* ---------------- 行情状态文案 ----------------
       拿不到数据时只显示「—」和原因，绝不编造数字。 */
    function metaText(stock, metrics) {
        var code = util.escapeHTML(stock.code || '--');
        /* 「追踪 N 天」单独包一层：320 窄屏放不下时只收这一段，
           代码永远保留，不会出现「追踪 15…」这种半截文案 */
        if (metrics.validCount) return code + '<span class="meta-days"> · 追踪 ' + metrics.daysTracked + ' 天</span>';
        if (stock.syncState === 'loading') return code + ' · 同步行情中';
        if (stock.syncState === 'error') return code + ' · 行情暂未取到';
        return code + ' · 待同步';
    }

    /* ---------------- 单行 ---------------- */
    function rowHtml(stock, date, extraClass) {
        var m = quote.returnsOf(stock);
        var todayClass = quote.trendClass(m.today);
        var cumulativeClass = quote.trendClass(m.cumulative);
        var spark = BT.sparkline.render(stock.track, stock.id);

        return '<div class="stock-row' + (extraClass ? ' ' + extraClass : '') + '" role="button" tabindex="0"'
            + ' data-date="' + util.escapeHTML(date) + '"'
            + ' data-stock="' + util.escapeHTML(stock.id) + '"'
            + ' aria-label="查看 ' + util.escapeHTML(stock.name || '未命名标的') + ' 详情">'
            + '<div class="stock-info">'
            + '<div class="stock-name">' + util.escapeHTML(stock.name || '未命名标的') + '</div>'
            + '<div class="stock-meta">' + metaText(stock, m) + '</div>'
            + '</div>'
            + '<div class="track-summary">'
            + (spark || '<span class="chart-placeholder" aria-hidden="true"></span>')
            + '<div class="performance">'
            + '<div class="perf-cell">'
            + '<span class="perf-val ' + todayClass + '">' + util.formatPercent(m.today) + '</span>'
            + '<span class="perf-label">今日</span></div>'
            + '<div class="perf-cell">'
            + '<span class="perf-val ' + cumulativeClass + '">' + util.formatPercent(m.cumulative) + '</span>'
            + '<span class="perf-label">累计</span></div>'
            + '</div>'
            + '</div>'
            + '</div>';
    }

    /* ---------------- 整卡汇总 ----------------
       百分比相加没有意义，所以用「等权平均」：当天所有拿到行情的标的算术平均。
       没有数据时返回 null，页面上显示「—」，绝不拿 0 冒充。 */
    function cardAggregate(stocks) {
        var todaySum = 0;
        var todayCount = 0;
        var cumSum = 0;
        var cumCount = 0;

        stocks.forEach(function (stock) {
            var m = quote.returnsOf(stock);
            if (m.today !== null) { todaySum += m.today; todayCount++; }
            if (m.cumulative !== null) { cumSum += m.cumulative; cumCount++; }
        });

        return {
            today: todayCount ? todaySum / todayCount : null,
            cumulative: cumCount ? cumSum / cumCount : null
        };
    }

    /* ---------------- 收藏列表 ----------------
       收藏组不按日期分组：一只标的 = 一张独立卡片。
       排序只在展示层做，不改动收藏引用顺序。 */
    function sortedFavorites() {
        var items = store.favoriteStocks();
        items.sort(function (a, b) {
            var av = quote.returnsOf(a)[favSortKey];
            var bv = quote.returnsOf(b)[favSortKey];
            // 没有行情的标的永远沉底，不参与涨跌幅排序
            if (av === null && bv === null) return 0;
            if (av === null) return 1;
            if (bv === null) return -1;
            return (av - bv) * favSortDir;
        });
        return items;
    }

    function favSortButton(key, label) {
        var active = favSortKey === key;
        return '<button class="fav-sort-btn' + (active ? ' active' : '')
            + (active && favSortDir === 1 ? ' is-asc' : '') + '" type="button"'
            + ' data-sort="' + key + '" aria-pressed="' + (active ? 'true' : 'false') + '">'
            + '<span>' + label + '</span>'
            + '<svg class="icon fav-sort-arrow' + (active ? '' : ' is-idle') + '" aria-hidden="true">'
            + '<use href="#i-chevron-down"></use></svg>'
            + '</button>';
    }

    function favHeadHtml(count) {
        return '<header class="view-head view-head--split">'
            + '<div class="view-head-main">'
            + '<p class="view-eyebrow">当前分组 · 收藏</p>'
            + '<div class="view-title-row">'
            + '<h2 class="view-title">收藏</h2>'
            + '<span class="view-count">' + count
            + '<span class="view-count-unit">只</span></span>'
            + '</div>'
            + '</div>'
            + '<div class="fav-sort" role="group" aria-label="按涨跌幅排序">'
            + favSortButton('cumulative', '累计涨幅')
            + favSortButton('today', '今日涨幅')
            + '</div>'
            + '</header>';
    }

    function renderFavorites() {
        disconnectObserver();
        loading = false;
        hasMore = false;
        cursor = 0;
        expandedDate = null;

        var items = sortedFavorites();
        var cards = items.map(function (stock) {
            return rowHtml(stock, stock.recDate || '', 'fav-card');
        }).join('');

        scroller().innerHTML = '<div class="fav-view">'
            + favHeadHtml(items.length)
            + (items.length
                ? '<div class="fav-list">' + cards + '</div>'
                : '<div class="empty-card fav-empty">'
                    + '<div class="empty-title">还没有收藏</div>'
                    + '<div class="empty-desc">打开任意标的详情，点右上角星标就能收藏到这里</div>'
                    + '</div>')
            + '</div>';

        syncStocks(items);
    }

    /* ---------------- 达标角标 ----------------
       一张卡里只要有股票达到 D3 / D5 / D10 / D15 任意一档，
       就在卡片左上角亮出对应小标签，作为回看统计的锚点。 */
    function badgesHtml(stocks) {
        var levels = statsCore ? statsCore.badgesOf(stocks) : [];
        if (!levels.length) return '';
        return '<span class="card-badges">'
            + levels.map(function (level) {
                return '<button class="card-badge" type="button"'
                    + ' data-level="' + util.escapeHTML(level.key) + '"'
                    + ' title="' + util.escapeHTML(level.key + '：' + level.rule) + '"'
                    + ' aria-label="查看 ' + util.escapeHTML(level.key) + ' 达标股票">'
                    + util.escapeHTML(level.key) + '</button>';
            }).join('')
            + '</span>';
    }

    /** 与行内 perf-cell 完全同构，靠 CSS 的 --perf-col 完成列对齐 */
    function perfCell(value, label) {
        return '<div class="perf-cell">'
            + '<span class="perf-val ' + quote.trendClass(value) + '">' + util.formatPercent(value) + '</span>'
            + '<span class="perf-label">' + label + '</span>'
            + '</div>';
    }

    /* ---------------- 单个批次（一张卡片） ---------------- */
    function cardHtml(date, collector) {
        var stocks = store.stocksOf(date);
        if (!stocks.length) return '';       // 空批次不出现空卡片
        if (collector) stocks.forEach(function (stock) { collector.push(stock); });

        var agg = cardAggregate(stocks);
        var badges = badgesHtml(stocks);
        var isOpen = date === expandedDate;
        var bodyId = 'cardBody-' + date;

        /* 卡头用 div 而不是 button：达标角标本身是按钮，
           套在 button 里会成为非法嵌套，点角标也会连带触发展开。 */
        return '<section class="feed-card' + (isOpen ? ' is-open' : '') + '"'
            + ' data-date="' + util.escapeHTML(date) + '">'
            + '<div class="card-head" role="button" tabindex="0"'
            + ' aria-expanded="' + (isOpen ? 'true' : 'false') + '"'
            + ' aria-controls="' + bodyId + '"'
            + ' aria-label="' + util.escapeHTML(date) + '，' + stocks.length + ' 只标的，点击' + (isOpen ? '收起' : '展开') + '">'
            + '<span class="card-heading">'
            + '<span class="card-date-row">'
            + '<span class="card-date">' + util.escapeHTML(date) + '</span>'
            + '<svg class="icon card-caret" aria-hidden="true"><use href="#i-chevron-down"></use></svg>'
            + '</span>'
            + '<span class="card-meta">'
            + '<span class="card-count">' + stocks.length + ' 只</span>'
            + (badges || '')
            + '</span>'
            + '</span>'
            + '<span class="card-perf">'
            + perfCell(agg.today, '今日')
            + perfCell(agg.cumulative, '累计')
            + '</span>'
            + '</div>'
            + '<div class="card-body" id="' + bodyId + '">'
            + '<div class="card-body-inner">'
            + stocks.map(function (stock) { return rowHtml(stock, date); }).join('')
            + '</div>'
            + '</div>'
            + '</section>';
    }

    /* ---------------- 行情同步 ----------------
       只同步「当前已渲染」的标的，不预取、不轮询。
       所有请求在 market 层串行限速，这里只负责把结果贴回对应的行。 */
    function syncStocks(stocks) {
        if (!BT.market || !stocks || !stocks.length) return;

        stocks.forEach(function (stock) {
            if (!stock || !stock.code || stock.code === '--') return;
            if (syncing[stock.id]) return;

            syncing[stock.id] = true;
            BT.market.ensureSeries(stock).then(function () {
                updateRow(stock);
            }, function () {
                updateRow(stock);
            }).then(function () {
                delete syncing[stock.id];
            });
        });
    }

    /** 行情回填后重算卡头汇总（否则今日/累计会停留在同步前的状态） */
    function refreshCardHead(card) {
        if (!card) return;
        var date = card.dataset.date;
        var stocks = [];
        Array.prototype.forEach.call(card.querySelectorAll('.stock-row'), function (row) {
            var found = store.findStock(date, row.dataset.stock);
            if (found) stocks.push(found);
        });

        var perf = card.querySelector('.card-perf');
        if (!perf) return;

        var agg = cardAggregate(stocks);
        perf.innerHTML = perfCell(agg.today, '今日') + perfCell(agg.cumulative, '累计');

        var meta = card.querySelector('.card-meta');
        if (meta) {
            meta.innerHTML = '<span class="card-count">' + stocks.length + ' 只</span>'
                + badgesHtml(stocks);
        }
    }

    /** 局部替换某只标的所在行，避免整列表重渲染导致滚动跳动 */
    function updateRow(stock) {
        if (!stock) return;
        var rows = scroller().querySelectorAll('.stock-row');
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].dataset.stock !== stock.id) continue;

            var card = rows[i].closest('.feed-card');
            var isFav = rows[i].classList.contains('fav-card');
            var holder = document.createElement('div');
            holder.innerHTML = rowHtml(stock, rows[i].dataset.date, isFav ? 'fav-card' : '');
            rows[i].parentNode.replaceChild(holder.firstElementChild, rows[i]);
            if (card) refreshCardHead(card);
            return;
        }
    }

    /* ---------------- 展开 / 收起 ----------------
       只允许一张展开：先全关，再打开目标那张。
       收起后不留「全部展开」状态 —— 卡头本身就是汇总信息，全收起也读得懂。 */
    function toggleCard(card) {
        if (!card) return;
        var date = card.dataset.date;
        var willOpen = !card.classList.contains('is-open');

        var all = scroller().querySelectorAll('.feed-card');
        Array.prototype.forEach.call(all, function (item) {
            item.classList.remove('is-open');
            var head = item.querySelector('.card-head');
            if (head) head.setAttribute('aria-expanded', 'false');
        });

        if (willOpen) {
            card.classList.add('is-open');
            var head = card.querySelector('.card-head');
            if (head) head.setAttribute('aria-expanded', 'true');
            expandedDate = date;
        } else {
            expandedDate = '';
        }
    }

    /* ---------------- 分页渲染 ---------------- */
    function appendPage() {
        if (loading || !hasMore) return;

        var list = util.el('feedList');
        var indicator = util.el('loadingIndicator');
        if (!list || !indicator) return;

        var dates = store.state.dates;
        loading = true;

        var html = '';
        var pageStocks = [];
        for (var i = 0; i < PAGE_SIZE; i++) {
            if (cursor >= dates.length) { hasMore = false; break; }
            html += cardHtml(dates[cursor], pageStocks);
            cursor++;
        }
        if (html) list.insertAdjacentHTML('beforeend', html);
        if (cursor >= dates.length) hasMore = false;

        loading = false;

        // 渲染完再同步行情：先把结构铺好，数据到了逐行贴回去
        syncStocks(pageStocks);

        if (!hasMore) {
            indicator.textContent = '已到最早记录';
            indicator.hidden = false;
            disconnectObserver();
        } else {
            // 还有更早的批次时不显示提示条，滚动到底部会自动续载
            indicator.hidden = true;
            observeSentinel();
        }
    }

    /* ---------------- 哨兵观察 ---------------- */
    function disconnectObserver() {
        if (observer) { observer.disconnect(); observer = null; }
    }

    function observeSentinel() {
        disconnectObserver();
        var sentinel = util.el('feedSentinel');
        if (!sentinel) return;

        observer = new IntersectionObserver(function (entries) {
            if (entries[0].isIntersecting && !loading && hasMore) {
                appendPage();
            }
        }, { root: scroller(), threshold: 0.1 });
        observer.observe(sentinel);
    }

    /* ---------------- 对外接口 ---------------- */
    /** 从指定日期开始重新渲染（用于切换日期 / 切换分组） */
    function resetTo(date) {
        disconnectObserver();
        loading = false;

        if (store.isFavoritesGroup(store.activeGroupId())) {
            renderFavorites();
            return;
        }

        renderShell();

        var dates = store.state.dates;
        if (!dates.length) {
            var list = util.el('feedList');
            if (list) {
                var group = store.activeGroup();
                list.innerHTML = '<div class="empty-card">'
                    + '<div class="empty-title">「' + util.escapeHTML(group ? group.name : '当前分组') + '」还没有推荐记录</div>'
                    + '<div class="empty-desc">点底部 + 录入第一条，行情会自动同步并计算收益</div>'
                    + '</div>';
            }
            hasMore = false;
            cursor = 0;
            expandedDate = null;
            return;
        }

        var index = dates.indexOf(date);
        cursor = index > 0 ? index : 0;
        hasMore = cursor < dates.length;

        // 最新那张默认展开：列表从哪天开始渲染，就默认展开哪天
        expandedDate = dates[cursor] || '';

        appendPage();
    }

    function teardown() {
        disconnectObserver();
        loading = false;
        cursor = 0;
        hasMore = true;
    }

    /** 绑定一次事件（事件委托，避免每张卡/每行挂 onclick） */
    function bindEvents() {
        var container = scroller();

        container.addEventListener('click', function (event) {
            var sortBtn = event.target.closest('.fav-sort-btn');
            if (sortBtn) {
                var key = sortBtn.dataset.sort;
                if (key === favSortKey) favSortDir *= -1;
                else { favSortKey = key; favSortDir = -1; }
                renderFavorites();
                return;
            }

            var badge = event.target.closest('.card-badge');
            if (badge) {
                if (BT.stats) BT.stats.openLevel(badge.dataset.level);
                return;
            }

            var head = event.target.closest('.card-head');
            if (head) { toggleCard(head.closest('.feed-card')); return; }

            var row = event.target.closest('.stock-row');
            if (!row) return;
            BT.drawer.open(row.dataset.stock);
        });

        container.addEventListener('keydown', function (event) {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            if (event.target.closest('.card-badge')) return;

            var head = event.target.closest('.card-head');
            if (head) {
                event.preventDefault();
                toggleCard(head.closest('.feed-card'));
                return;
            }

            var row = event.target.closest('.stock-row');
            if (!row) return;
            event.preventDefault();
            BT.drawer.open(row.dataset.stock);
        });
    }

    /* ---------------- 定时刷新 ----------------
       页面开着不动时行情不会自己变，所以按固定间隔重拉当前列表。
       只刷「已经渲染出来的行」，不预取、不动滚动位置。 */
    var refreshing = false;

    function refreshVisible() {
        if (refreshing || !BT.market) return Promise.resolve();

        var stocks = [];
        Array.prototype.forEach.call(scroller().querySelectorAll('.stock-row'), function (row) {
            var found = store.findStock(row.dataset.date, row.dataset.stock);
            if (!found) {
                var located = store.locateStock(row.dataset.stock);
                found = located && located.stock;
            }
            if (found) stocks.push(found);
        });
        if (!stocks.length) return Promise.resolve();

        refreshing = true;
        return BT.market.syncMany(stocks, {
            force: true,
            onProgress: function (stats, stock) { updateRow(stock); }
        }).then(function () {
            refreshing = false;
        }, function () {
            refreshing = false;
        });
    }

    BT.feed = {
        resetTo: resetTo,
        teardown: teardown,
        updateRow: updateRow,
        refreshVisible: refreshVisible,
        bindEvents: bindEvents
    };
})(window.BT);
