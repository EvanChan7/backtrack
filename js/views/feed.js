/* ============================================================
   views/feed.js — 每日批次流（无限滚动 + 单开手风琴 + 左滑删除）
   ------------------------------------------------------------
   每张卡片 = 一个推荐日：卡头是日期与整卡收益，卡身是当天标的。
   同一时刻只展开一张，展开新的会自动收起旧的（最新那张默认展开）。
   点击行的事件通过委托交给 drawer。

   删除入口（delete 路径必须浅）：
     · 卡片收起时，左滑卡头 → 删除整组（这一天的全部标的）
     · 卡片展开后，左滑单行 → 删除这只标的
   两者都给「撤销」提示，误触可一键还原。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var quote = BT.quote;
    var store = BT.store;
    var statsCore = BT.statsCore;

    var PAGE_SIZE = 5;
    // 单个日期 / 收藏列表只先生成一小批节点，避免 iPhone 一次承载数千行 DOM。
    var STOCK_PAGE_SIZE = 50;
    var favoriteItemsCache = [];

    var cursor = 0;          // 下一条待渲染的日期索引
    var startCursor = 0;     // 本页起始索引（删除后据此重算 cursor）
    var loading = false;
    var hasMore = true;
    var observer = null;
    var expandedDate = null; // 当前展开的日期（空串 = 全部收起）
    var syncing = Object.create(null);   // stockId -> true，避免重复排队
    var syncQueue = [];
    var syncQueueRunning = false;
    var favSortKey = 'cumulative';       // 收藏排序字段：cumulative / today
    var favSortDir = -1;                 // -1 降序，1 升序

    function scroller() { return util.el('appContent'); }
    function isFavView() { return store.isFavoritesGroup(store.activeGroupId()); }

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
        /* 代码后面跟行业名（有就显示，与详情页同一口径），一眼看清是什么票 */
        var industry = stock.industry ? ' <span class="meta-industry">' + util.escapeHTML(stock.industry) + '</span>' : '';
        if (metrics.validCount) {
            /* 还没走到建仓日（D1）就还没有成本价，没有持仓可言：
               说清楚在等什么，别让一个孤零零的「-」像出了故障。 */
            if (!quote.entryPrice(stock.track)) {
                return code + industry + '<span class="meta-days"> · 待建仓</span>';
            }
            return code + industry;
        }
        if (stock.syncState === 'loading') return code + industry + ' · 同步行情中';
        if (stock.syncState === 'error') return code + industry + ' · 行情暂未取到';
        return code + industry + ' · 待同步';
    }

    /** 「累计」标签的动态文案：走到第几天就写 D几累计（D0 尚未建仓时写「累计」） */
    function cumulativeLabel(metrics) {
        var days = metrics && metrics.daysTracked;
        return days > 0 ? 'D' + days + '累计' : '累计';
    }

    /* ---------------- 行内达标标识 ----------------
       卡片收起时只在卡头亮 D3/D5/D10/D15，展开后必须能看出「是哪只」，
       所以把同一枚标识也挂到股票名旁边。

       一行放不下四枚纯色标签（四枚 ~95px，名字会被挤成一个字），
       所以行内只留「最高的两档」：档位越往后越重，D10/D15 才是要一眼看到的信号，
       而「同时也过了 D3」对判断这只票没有增量信息。卡头仍然列全四档。 */
    var ROW_BADGE_MAX = 4;

    function rowBadgesHtml(stock) {
        var levels = statsCore ? statsCore.levelsOf(stock) : [];
        if (!levels.length) return '';
        return '<span class="row-badges">'
            + levels.slice(-ROW_BADGE_MAX).map(function (level) {
                /* lv-D3 / lv-D5 … 各给一个色相：扫一眼颜色就知道到了第几档 */
                return '<span class="row-badge lv-' + util.escapeHTML(level.key) + '" title="'
                    + util.escapeHTML(level.range + ' ' + level.rule + '（' + util.formatPercent(level.gain) + '）')
                    + '">' + util.escapeHTML(level.key) + '</span>';
            }).join('')
            + '</span>';
    }

    /* 最新收盘价取自 quote.lastPriceOf（列表行与检索卡共用） */

    /* ---------------- 单行 ----------------
       外层是左滑容器：内容层负责位移，删除按钮永远躺在右侧被内容压着。
       role/tabindex 仍在 .stock-row 上，键盘与读屏行为不变。 */
    function rowHtml(stock, date, extraClass) {
        var m = quote.returnsOf(stock);
        var todayClass = quote.trendClass(m.today);
        var cumulativeClass = quote.trendClass(m.cumulative);
        var price = quote.lastPriceOf(stock);
        var isFav = extraClass === 'fav-card';
        var name = util.escapeHTML(stock.name || '未命名标的');
        /* 走完 D15 就不再收录，「今日」那一格其实是截止日 D15 的涨跌。
           换个标签比让它永远停在旧数字上诚实 —— 这一列从此不再更新。 */
        var dayLabel = m.ended ? 'D15' : '今日';

        return '<div class="swipe-item swipe-item--row" data-swipe="stock"'
            + ' data-date="' + util.escapeHTML(date) + '"'
            + ' data-stock="' + util.escapeHTML(stock.id) + '">'
            /* 圆形按钮只放图标：文案交给 aria-label，
               塞进 46px 的圆里会折成竖排「删/除」 */
            + '<button class="swipe-action" type="button" tabindex="-1"'
            + ' aria-label="' + (isFav ? '取消收藏 ' : '删除 ') + name + '">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-trash"></use></svg>'
            + '</button>'
            + '<div class="swipe-content">'
            + '<div class="stock-row' + (extraClass ? ' ' + extraClass : '') + '" role="button" tabindex="0"'
            + ' data-date="' + util.escapeHTML(date) + '"'
            + ' data-stock="' + util.escapeHTML(stock.id) + '"'
            + ' aria-label="查看 ' + name + ' 详情">'
            + '<div class="stock-info">'
            + '<div class="stock-title-row">'
            + '<span class="stock-name">' + name + '</span>'
            + rowBadgesHtml(stock)
            + '</div>'
            + '<div class="stock-meta">' + metaText(stock, m) + '</div>'
            + '</div>'
            + '<div class="track-summary">'
            + '<div class="stock-price">'
            /* 股价与涨跌同一套色：当日上涨红、下跌绿、平盘中性 */
            + '<span class="stock-price-val ' + quote.trendClass(m.today) + '">'
            + (price === null ? util.NO_DATA : price.toFixed(2)) + '</span>'
            + '<span class="stock-price-label">股价</span>'
            + '</div>'
            + '<div class="performance">'
            + '<div class="perf-cell">'
            + '<span class="perf-val ' + todayClass + '">' + util.formatPercent(m.today) + '</span>'
            + '<span class="perf-label">' + dayLabel + '</span></div>'
            + '<div class="perf-cell">'
            + '<span class="perf-val ' + cumulativeClass + '">' + util.formatPercent(m.cumulative) + '</span>'
            + '<span class="perf-label">' + cumulativeLabel(m) + '</span></div>'
            + '</div>'
            + '</div>'
            + '</div>'
            + '</div>'
            + '</div>';
    }

    /* ---------------- 整卡汇总 ----------------
       百分比相加没有意义，所以用「等权平均」：当天所有拿到行情的标的算术平均。
       没有数据时返回 null，页面上显示「—」，绝不拿 0 冒充。

       与 D15 截止的关系（口径要一致，否则卡头会比行内数字更乐观）：
         · 还有在跟踪的标的 → 只平均它们，标签仍是「今日」；
         · 全卡都已截止     → 平均各自 D15 那天的涨跌，标签换成「D15」，
                             因为这一列从此不再更新，写「今日」就是骗人。 */
    function cardAggregate(stocks) {
        var todaySum = 0;
        var todayCount = 0;
        var endedSum = 0;
        var endedCount = 0;
        var cumSum = 0;
        var cumCount = 0;
        var maxDays = 0;

        stocks.forEach(function (stock) {
            var m = quote.returnsOf(stock);
            if (m.today !== null) {
                if (m.ended) { endedSum += m.today; endedCount++; }
                else { todaySum += m.today; todayCount++; }
            }
            if (m.cumulative !== null) {
                cumSum += m.cumulative;
                cumCount++;
                if (m.daysTracked > maxDays) maxDays = m.daysTracked;
            }
        });

        var live = todayCount > 0;

        return {
            today: live
                ? todaySum / todayCount
                : (endedCount ? endedSum / endedCount : null),
            todayLabel: live ? '今日' : (endedCount ? 'D15' : '今日'),
            cumulative: cumCount ? cumSum / cumCount : null,
            cumulativeLabel: maxDays > 0 ? 'D' + maxDays + '累计' : '累计'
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
        startCursor = 0;
        expandedDate = null;

        var items = sortedFavorites();
        favoriteItemsCache = items.slice();
        var firstBatch = items.slice(0, STOCK_PAGE_SIZE);
        var cards = firstBatch.map(function (stock) {
            return rowHtml(stock, stock.recDate || '', 'fav-card');
        }).join('');
        if (items.length > firstBatch.length) {
            cards += moreRowsButton('favorites', firstBatch.length, items.length);
        }

        scroller().innerHTML = '<div class="fav-view">'
            + favHeadHtml(items.length)
            + (items.length
                ? '<div class="fav-list">' + cards + '</div>'
                : '<div class="empty-card fav-empty">'
                    + '<div class="empty-title">还没有收藏</div>'
                    + '<div class="empty-desc">打开任意标的详情，点右上角星标就能收藏到这里</div>'
                    + '</div>')
            + '</div>';

        syncStocks(firstBatch);
    }

    function moreRowsButton(kind, shown, total, date) {
        var label = '加载更多 · 已显示 ' + shown + ' / ' + total;
        return '<button class="list-more ' + (kind === 'favorites' ? 'fav-more' : 'card-more') + '"'
            + ' type="button" data-kind="' + kind + '"'
            + (date ? ' data-date="' + util.escapeHTML(date) + '"' : '')
            + ' aria-label="' + label + '">' + label + '</button>';
    }

    function appendMoreRows(button) {
        if (!button) return;
        var kind = button.dataset.kind;
        if (kind === 'favorites') {
            var favList = button.closest('.fav-list');
            if (!favList) return;
            var rendered = Object.create(null);
            Array.prototype.forEach.call(favList.querySelectorAll('.stock-row'), function (row) {
                rendered[row.dataset.stock] = true;
            });
            var remaining = favoriteItemsCache.filter(function (stock) { return !rendered[stock.id]; });
            var next = remaining.slice(0, STOCK_PAGE_SIZE);
            if (next.length) {
                button.insertAdjacentHTML('beforebegin', next.map(function (stock) {
                    return rowHtml(stock, stock.recDate || '', 'fav-card');
                }).join(''));
                syncStocks(next);
            }
            var shownFav = favList.querySelectorAll('.stock-row').length;
            if (shownFav >= favoriteItemsCache.length) button.remove();
            else {
                var favLabel = '加载更多 · 已显示 ' + shownFav + ' / ' + favoriteItemsCache.length;
                button.textContent = favLabel;
                button.setAttribute('aria-label', favLabel);
            }
            return;
        }

        if (kind !== 'card') return;
        var inner = button.closest('.card-body-inner');
        var date = button.dataset.date;
        if (!inner || !date) return;
        var allStocks = store.stocksOf(date);
        var existing = Object.create(null);
        Array.prototype.forEach.call(inner.querySelectorAll('.stock-row'), function (row) {
            existing[row.dataset.stock] = true;
        });
        var remainingStocks = allStocks.filter(function (stock) { return !existing[stock.id]; });
        var nextStocks = remainingStocks.slice(0, STOCK_PAGE_SIZE);
        if (nextStocks.length) {
            button.insertAdjacentHTML('beforebegin', nextStocks.map(function (stock) {
                return rowHtml(stock, date);
            }).join(''));
            syncStocks(nextStocks);
        }
        var shown = inner.querySelectorAll('.stock-row').length;
        if (shown >= allStocks.length) button.remove();
        else {
            var cardLabel = '加载更多 · 已显示 ' + shown + ' / ' + allStocks.length;
            button.textContent = cardLabel;
            button.setAttribute('aria-label', cardLabel);
        }
    }

    /* ---------------- 达标角标 ----------------
       一张卡里只要有股票达到 D3 / D5 / D10 / D15 任意一档，
       就在卡片左上角亮出对应小标签，作为回看统计的锚点。 */
    function badgesHtml(stocks) {
        var levels = statsCore ? statsCore.badgesOf(stocks) : [];
        if (!levels.length) return '';
        return '<span class="card-badges">'
            + levels.map(function (level) {
                return '<span class="card-badge lv-' + util.escapeHTML(level.key) + '"'
                    + ' title="' + util.escapeHTML(level.key + '：' + level.rule) + '">'
                    + util.escapeHTML(level.key) + '</span>';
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

        var agg = cardAggregate(stocks);
        var badges = badgesHtml(stocks);
        var isOpen = date === expandedDate;
        var bodyId = 'cardBody-' + date;
        var visibleStocks = stocks.slice(0, STOCK_PAGE_SIZE);
        if (collector) visibleStocks.forEach(function (stock) { collector.push(stock); });
        var rowsHtml = visibleStocks.map(function (stock) { return rowHtml(stock, date); }).join('');
        if (stocks.length > visibleStocks.length) {
            rowsHtml += moreRowsButton('card', visibleStocks.length, stocks.length, date);
        }

        /* 卡头用 div 而不是 button：达标角标本身是按钮，
           套在 button 里会成为非法嵌套，点角标也会连带触发展开。 */
        return '<div class="swipe-item swipe-item--card" data-swipe="date" data-date="' + util.escapeHTML(date) + '">'
            + '<button class="swipe-action" type="button" tabindex="-1"'
            + ' aria-label="删除 ' + util.escapeHTML(date) + ' 整组">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-trash"></use></svg>'
            + '</button>'
            + '<div class="swipe-content">'
            + '<section class="feed-card' + (isOpen ? ' is-open' : '') + '"'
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
            + perfCell(agg.today, agg.todayLabel)
            + perfCell(agg.cumulative, agg.cumulativeLabel)
            + '</span>'
            + '</div>'
            + '<div class="card-body" id="' + bodyId + '">'
            + '<div class="card-body-inner">'
            + rowsHtml
            + '</div>'
            + '</div>'
            + '</section>'
            + '</div>'
            + '</div>';
    }

    /* ---------------- 行情同步 ----------------
       只同步「当前已渲染」的标的，不预取、不轮询。
       所有请求在 market 层串行限速，这里只负责把结果贴回对应的行。 */
    function syncStocks(stocks) {
        if (!BT.market || !stocks || !stocks.length) return;

        stocks.forEach(function (stock) {
            if (!stock || !stock.code || stock.code === '--' || syncing[stock.id]) return;
            syncing[stock.id] = true;
            syncQueue.push(stock);
        });
        pumpSyncQueue();
    }

    /**
     * 按行情层定义的 maxSync 分批同步。旧版在这里逐只调用 ensureSeries，
     * 会把一个日期卡片内的所有未完成标的瞬间塞进全局请求队列；当单批达到
     * 数百/数千只时，会形成很长的请求长龙。现在只向行情层提交 60 只一批，
     * 批次结束后再继续，限制同时排队的任务数量。
     */
    function pumpSyncQueue() {
        if (syncQueueRunning || !syncQueue.length || !BT.market) return;
        syncQueueRunning = true;
        var batchSize = BT.market.maxSync || 60;
        var batch = syncQueue.splice(0, batchSize);

        BT.market.syncMany(batch, {
            limit: batchSize,
            onProgress: function (stats, stock) { updateRow(stock); }
        }).then(function () {
            batch.forEach(function (stock) { delete syncing[stock.id]; });
            syncQueueRunning = false;
            if (syncQueue.length) setTimeout(pumpSyncQueue, 900);
        }, function () {
            batch.forEach(function (stock) { delete syncing[stock.id]; });
            syncQueueRunning = false;
            if (syncQueue.length) setTimeout(pumpSyncQueue, 1800);
        });
    }

    /** 行情回填后重算卡头汇总（否则今日/累计会停留在同步前的状态） */
    function refreshCardHead(card) {
        if (!card) return;
        var date = card.dataset.date;
        var stocks = store.stocksOf(date);
        var inner = card.querySelector('.card-body-inner');
        var shown = inner ? inner.querySelectorAll('.stock-row').length : 0;
        var moreButton = inner && inner.querySelector('.card-more');
        if (moreButton) {
            if (shown >= stocks.length) moreButton.remove();
            else {
                var moreLabel = '加载更多 · 已显示 ' + shown + ' / ' + stocks.length;
                moreButton.textContent = moreLabel;
                moreButton.setAttribute('aria-label', moreLabel);
            }
        }

        var perf = card.querySelector('.card-perf');
        if (!perf) return;

        var agg = cardAggregate(stocks);
        perf.innerHTML = perfCell(agg.today, agg.todayLabel) + perfCell(agg.cumulative, agg.cumulativeLabel);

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
            var next = holder.firstElementChild;   // .swipe-item
            var parent = rows[i].closest('.swipe-item');
            if (parent && parent.parentNode) {
                parent.parentNode.replaceChild(next, parent);
            } else {
                rows[i].parentNode.replaceChild(next.querySelector('.stock-row'), rows[i]);
            }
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

    /* ============================================================
       左滑删除
       ------------------------------------------------------------
       手势自己实现（pointer events），因为浏览器没有原生的 swipe-to-delete。
       判定顺序：先看水平位移是否压过垂直，纵向就直接放行交给浏览器滚动，
       这样列表滚动不会被手势抢走。
       ============================================================ */
    var SWIPE_W_FALLBACK = 62;  // 读不到 --swipe-w 时的兜底宽度
    var SWIPE_OPEN = 0.42;      // 超过这个比例就停在打开态
    var drag = null;            // 当前拖动状态
    var openItem = null;        // 当前打开的那一条（同一时刻只允许一条）
    /* 拖动结束后浏览器可能补一个 click（有时干脆不补），所以用时间窗而不是布尔标记：
       窗口内的第一个 click 被吃掉，窗口一过自动失效 —— 否则会连带吞掉紧接着的那次真实点按 */
    var suppressUntil = 0;

    /** 读 tokens.css 里的 px 变量；读不到就用兜底值，绝不让手势终点错位 */
    function cssPx(name, fallback) {
        var raw = getComputedStyle(document.documentElement).getPropertyValue(name);
        var value = parseFloat(raw);
        return value > 0 ? value : fallback;
    }

    function swipeWidth() { return cssPx('--swipe-w', SWIPE_W_FALLBACK); }

    /**
     * 拖动位移：整块平移，不改宽度。
     * 收窄内容会让行内网格重新分配列宽 —— 日期、代码、涨跌幅被压成一团，
     * 视觉上像缩小了一号字体，比直接裁掉几个字难看得多。
     * 裁切交给 .swipe-item 的 overflow: hidden，左边被切多少都认。
     */
    function setOffset(content, dx) {
        content.style.transform = dx ? 'translate3d(' + dx.toFixed(1) + 'px,0,0)' : '';
    }

    /* 圆形删除按钮跟手：进度 0–1 直接映射成透明度与缩放。
       不写成 CSS 变量是因为自定义属性不做补间，拖动时会一格一格跳。 */
    function paintAction(item, progress) {
        if (!item) return;
        var btn = item.querySelector('.swipe-action');
        if (!btn) return;
        var p = Math.max(0, Math.min(1, progress));
        btn.style.opacity = p.toFixed(2);
        btn.style.transform = 'translateY(-50%) scale(' + (0.5 + 0.5 * p).toFixed(3) + ')';
    }

    /* 交还给 CSS：清掉内联值，让 .is-open 的回弹过渡从当前值接手 */
    function clearAction(item) {
        if (!item) return;
        var btn = item.querySelector('.swipe-action');
        if (!btn) return;
        btn.style.opacity = '';
        btn.style.transform = '';
    }

    function closeSwipe(item) {
        if (!item) return;
        item.classList.remove('is-open');
        item.classList.remove('is-dragging');
        var content = item.querySelector('.swipe-content');
        if (content) setOffset(content, 0);
        clearAction(item);
        if (openItem === item) openItem = null;
    }

    function openSwipeItem(item) {
        if (openItem && openItem !== item) closeSwipe(openItem);
        var content = item.querySelector('.swipe-content');
        item.classList.remove('is-dragging');
        if (content) setOffset(content, 0);
        clearAction(item);
        item.classList.add('is-open');
        openItem = item;
    }

    function onPointerDown(event) {
        if (event.pointerType === 'mouse' && event.button !== 0) return;

        if (event.target.closest('.swipe-action')) return;      // 让动作按钮自己的 click 生效

        var item = event.target.closest('.swipe-item');
        if (!item) {
            if (openItem) closeSwipe(openItem);
            return;
        }
        /* 整组删除只在收起时可用：展开状态下卡头继续左滑没有意义，
           单只删除交给行自己的滑动，避免两种手势打架 */
        if (item.dataset.swipe === 'date' && item.querySelector('.feed-card.is-open')) return;

        var content = item.querySelector('.swipe-content');
        if (!content) return;

        var width = swipeWidth();
        drag = {
            item: item,
            content: content,
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            width: width,
            base: item.classList.contains('is-open') ? -width : 0,
            axis: null,
            dx: 0,
            moved: false
        };
    }

    function onPointerMove(event) {
        if (!drag || event.pointerId !== drag.pointerId) return;

        var dxRaw = event.clientX - drag.startX;
        var dyRaw = event.clientY - drag.startY;

        if (!drag.axis) {
            if (Math.abs(dxRaw) < 6 && Math.abs(dyRaw) < 6) return;
            if (Math.abs(dyRaw) >= Math.abs(dxRaw)) { drag = null; return; }   // 纵向滚动
            drag.axis = 'x';
            drag.item.classList.add('is-dragging');
        }

        event.preventDefault();

        var width = drag.width;
        var dx = drag.base + dxRaw;
        if (dx > 0) dx *= 0.18;                                              // 向右拉出阻尼
        if (dx < -width) dx = -width + (dx + width) * 0.22;                  // 向左越界阻尼

        if (Math.abs(dxRaw) > 4) drag.moved = true;
        drag.dx = dx;
        setOffset(drag.content, dx);
        paintAction(drag.item, -dx / width);
    }

    function endDrag() {
        if (!drag) return;
        var state = drag;
        drag = null;
        state.item.classList.remove('is-dragging');
        if (state.axis !== 'x') return;

        if (state.moved) suppressUntil = Date.now() + 320;
        if (state.dx <= -state.width * SWIPE_OPEN) openSwipeItem(state.item);
        else closeSwipe(state.item);
    }

    /* ---------------- 移除动画 ----------------
       直接 remove 会让下面的内容「跳」上来，先塌陷高度再删节点。 */
    function collapseOut(node, done) {
        if (!node) { if (done) done(); return; }
        node.style.height = node.offsetHeight + 'px';
        node.style.overflow = 'hidden';
        node.classList.add('is-removing');
        node.style.pointerEvents = 'none';

        requestAnimationFrame(function () {
            node.style.height = '0px';
            node.style.opacity = '0';
        });

        setTimeout(function () {
            node.remove();
            if (done) done();
        }, 240);
    }

    function rowItemOf(stockId) {
        var items = scroller().querySelectorAll('.swipe-item--row');
        for (var i = 0; i < items.length; i++) {
            if (items[i].dataset.stock === stockId) return items[i];
        }
        return null;
    }

    function cardItemOf(date) {
        var items = scroller().querySelectorAll('.swipe-item--card');
        for (var i = 0; i < items.length; i++) {
            if (items[i].dataset.date === date) return items[i];
        }
        return null;
    }

    /** 删除后重算「下一页从哪开始」，否则无限滚动会漏掉或重复日期 */
    function syncCursor() {
        var rendered = scroller().querySelectorAll('.feed-card').length;
        cursor = startCursor + rendered;
        hasMore = cursor < store.state.dates.length;

        var indicator = util.el('loadingIndicator');
        if (!indicator) return;
        if (!hasMore) {
            indicator.hidden = false;
            disconnectObserver();
        } else {
            indicator.hidden = true;
            observeSentinel();
        }
    }

    /** 删除只做了局部 DOM，桌面侧边栏的日期树与分组里的只数要单独对齐 */
    function refreshChrome() {
        if (BT.sidebar) BT.sidebar.render({ scrollActive: false });
        if (BT.groups) BT.groups.render();
    }

    /** 整页都删空时回到空态，而不是留一片黑 */
    function fallbackIfEmpty() {
        if (scroller().querySelector('.feed-card')) return;
        var indicator = util.el('loadingIndicator');
        if (indicator) indicator.hidden = true;
        resetTo(store.state.selectedDate);
    }

    /**
     * 删除后的撤销条。
     * 还原时连「当时看的是哪一天」一起还原 —— 删掉最新一天时 refreshDates 会把
     * 选中日期挪到前一天，只补数据不补选中态的话，卡片会出现在列表上方看不见。
     */
    function undoToast(message, snapshots, expandDate, selectedDate) {
        util.showToast(message, {
            action: {
                label: '撤销',
                onPick: function () {
                    store.restoreRemoved(snapshots);
                    if (selectedDate) store.setSelectedDate(selectedDate);
                    store.persist(false);
                    if (BT.app) BT.app.render({ keepScroll: true, expandDate: expandDate });
                }
            }
        });
    }

    function deleteStock(stockId) {
        var found = store.locateStock(stockId);
        if (!found) { util.showToast('这条记录可能已经删除了'); return; }

        var name = found.stock.name || '标的';
        var date = found.date;
        var selectedDate = store.state.selectedDate;
        var snapshots = store.takeStock(stockId);
        if (!snapshots) { util.showToast('删除失败，请重试'); return; }

        store.persist(false);

        var item = rowItemOf(stockId);
        var card = item ? item.closest('.feed-card') : null;

        collapseOut(item, function () {
            if (!card) { syncCursor(); return; }
            // DOM 只渲染了前若干行；是否整组为空必须以存储层全量记录为准。
            if (!store.stocksOf(date).length) {
                if (expandedDate === date) expandedDate = '';
                collapseOut(card.closest('.swipe-item--card'), function () {
                    syncCursor();
                    refreshChrome();
                    fallbackIfEmpty();
                });
                return;
            }
            refreshCardHead(card);
            syncCursor();
            refreshChrome();
        });

        undoToast('已删除「' + name + '」', snapshots, date, selectedDate);
    }

    function deleteDate(date) {
        var stocks = store.stocksOf(date);
        if (!stocks.length) { util.showToast('这一天已经没有标的了'); return; }

        var selectedDate = store.state.selectedDate;
        var snapshots = store.takeBatch(date);
        if (!snapshots) { util.showToast('删除失败，请重试'); return; }

        store.persist(false);
        if (expandedDate === date) expandedDate = '';

        collapseOut(cardItemOf(date), function () {
            syncCursor();
            refreshChrome();
            fallbackIfEmpty();
        });

        undoToast('已删除 ' + date + ' 整组 · ' + snapshots.length + ' 只', snapshots, date, selectedDate);
    }

    /** 收藏组的删除只摘引用，不动原记录 —— 不给出「整组删除」这种破坏性入口 */
    function removeFavorite(stockId) {
        var found = store.locateStock(stockId);
        if (!found) { util.showToast('这条记录可能已经删除了'); return; }
        var name = found.stock.name || '标的';

        store.toggleFavorite(stockId);
        store.persist(false);

        var item = rowItemOf(stockId);
        collapseOut(item, function () {
            if (BT.app) BT.app.refreshFavorites();
        });

        util.showToast('已取消收藏「' + name + '」', {
            action: {
                label: '撤销',
                onPick: function () {
                    store.toggleFavorite(stockId);
                    store.persist(false);
                    if (BT.app) BT.app.refreshFavorites();
                }
            }
        });
    }

    function handleSwipeAction(item) {
        if (!item) return;
        if (item.dataset.swipe === 'date') { deleteDate(item.dataset.date); return; }
        if (isFavView()) removeFavorite(item.dataset.stock);
        else deleteStock(item.dataset.stock);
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
    /** 从指定日期开始重新渲染（用于切换日期 / 切换分组 / 撤销后回填） */
    function resetTo(date, expandDate) {
        disconnectObserver();
        loading = false;
        drag = null;
        openItem = null;

        if (isFavView()) {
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
            startCursor = 0;
            expandedDate = null;
            return;
        }

        var index = dates.indexOf(date);
        cursor = index > 0 ? index : 0;
        startCursor = cursor;
        hasMore = cursor < dates.length;

        // 最新那张默认展开：列表从哪天开始渲染，就默认展开哪天
        expandedDate = (expandDate && dates.indexOf(expandDate) >= 0)
            ? expandDate
            : (dates[cursor] || '');

        appendPage();
    }

    function teardown() {
        disconnectObserver();
        loading = false;
        cursor = 0;
        startCursor = 0;
        hasMore = true;
        drag = null;
        openItem = null;
    }

    /** 绑定一次事件（事件委托，避免每张卡/每行挂 onclick） */
    function bindEvents() {
        var container = scroller();

        // 拖动刚结束时浏览器还会补一个 click，这里在捕获阶段吃掉它
        container.addEventListener('click', function (event) {
            if (!suppressUntil || Date.now() > suppressUntil) { suppressUntil = 0; return; }
            suppressUntil = 0;
            event.preventDefault();
            event.stopPropagation();
        }, true);

        container.addEventListener('click', function (event) {
            var moreButton = event.target.closest('.list-more');
            if (moreButton) {
                appendMoreRows(moreButton);
                return;
            }

            var sortBtn = event.target.closest('.fav-sort-btn');
            if (sortBtn) {
                var key = sortBtn.dataset.sort;
                if (key === favSortKey) favSortDir *= -1;
                else { favSortKey = key; favSortDir = -1; }
                renderFavorites();
                return;
            }

            var action = event.target.closest('.swipe-action');
            if (action) {
                handleSwipeAction(action.closest('.swipe-item'));
                return;
            }

            // 有打开的左滑项时，第一次点按只负责收起，不触发任何跳转
            if (openItem) {
                closeSwipe(openItem);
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

        /* 指针事件挂在 document：手指滑出列表区域（划过 Dock）时也能继续跟手 */
        container.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('pointermove', onPointerMove, { passive: false });
        document.addEventListener('pointerup', endDrag);
        document.addEventListener('pointercancel', endDrag);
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
            /* 走完 D15 的标的不再刷新：它已经截止，重拉也只会拿到同样的 16 根 */
            if (found && !quote.isFinished(found.track) && !syncing[found.id]) stocks.push(found);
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
