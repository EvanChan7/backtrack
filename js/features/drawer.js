/* ============================================================
   features/drawer.js — 个股详情抽屉
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var quote = BT.quote;
    var store = BT.store;

    var overlay = null;
    var drawer = null;
    var bound = false;
    var openToken = 0;
    var openStockId = null;   // 当前抽屉展示的标的 id（编辑/删除据此定位）

    function currentRecord() {
        if (!openStockId) return null;
        return store.locateStock(openStockId);
    }

    /* 口径统一收在 core/quote.js：详情页与统计页共用同一套定义。
       「日内基准（前收）」也搬去了那边（quote.sessionBase），
       四格的「最高%」与页头的「最高累计」用的是同一个分母。 */
    var pctFrom = quote.pctFrom;
    var entryPrice = quote.entryPrice;

    /* 股价格：这一天的实际收盘价（元），后面四格是它相对前收的百分比。
       颜色跟「收盘」格同一支笔：涨红跌绿，一套体系 */
    function priceCell(record, base) {
        var price = record && typeof record.price === 'number' && isFinite(record.price) ? record.price : null;
        var pct = price === null ? null : pctFrom(price, base);
        return '<div class="tl-cell">'
            + '<span class="tl-label">股价</span>'
            + '<span class="tl-value ' + quote.trendClass(pct) + '">'
            + (price === null ? util.NO_DATA : price.toFixed(2)) + '</span>'
            + '</div>';
    }

    function cellHtml(label, value, base) {
        var pct = pctFrom(value, base);
        return '<div class="tl-cell">'
            + '<span class="tl-label">' + label + '</span>'
            + '<span class="tl-value ' + quote.trendClass(pct) + '">' + util.formatPercent(pct) + '</span>'
            + '</div>';
    }

    function timelineHtml(track) {
        var entry = entryPrice(track);   // 建仓价（D1 最低价）：累计收益的 100%

        /* 每天的日内基准（前收）由 quote.sessionBase 统一给出：
           四格里的「最高」与页头「最高累计」用的是同一个分母，
           两处数字必然对得上。 */
        var html = '';

        for (var j = track.length - 1; j >= 0; j--) {
            var record = track[j] || {};
            if (!quote.isValidPrice(record)) continue;

            /* D0 只是加入观察的那天，还没建仓；D1 才是买点的所在日。
               所以 D0 行不显示「收盘累计」（没有持仓，无从算起），
               D1 行标成建仓日 —— 它的「最低」就是成本价。 */
            var isWatch = (j === 0);
            var isEntry = (j === 1);
            var gain = isWatch ? null : pctFrom(record.price, entry);
            var base = quote.sessionBase(track, j);
            var dayIndex = 'D' + j;

            html += '<div class="timeline-day' + (isEntry ? ' is-entry' : '') + '">'
                + '<div class="tl-header">'
                + '<div class="tl-meta">'
                + '<span class="tl-date">' + util.escapeHTML(record.date || '日期待补充') + '</span>'
                + '<span class="tl-day-idx' + (isWatch ? ' is-day0' : '') + (isEntry ? ' is-entry' : '') + '">' + dayIndex + '</span>'
                + '</div>'
                /* 只留「累计」：当天的涨跌幅在下方四格的「收盘」里已经有了，
                   重复一遍反而把 header 挤满。
                   D0 没建仓，累计无意义，这一格留空。 */
                + '<div class="tl-price-group">'
                + '<span class="tl-metric">'
                + '<span class="tl-tag">' + (isWatch ? '观察日' : isEntry ? '建仓日' : '收盘累计') + '</span>'
                + '<span class="tl-change ' + quote.trendClass(gain) + '">'
                + (isWatch ? '' : util.formatPercent(gain)) + '</span>'
                + '</span>'
                + '</div>'
                + '</div>'
                /* 四格是「当天这根 K 线相对前收的位置」，与右上「当日」同口径。
                   最后一格给收盘价而不是昨收 —— 昨收是它的分母，写出来恒为 0.00%。 */
                + '<div class="tl-grid">'
                + priceCell(record, base)
                + cellHtml('开盘', record.open, base)
                + cellHtml('最高', record.high, base)
                + cellHtml('最低', record.low, base)
                + cellHtml('收盘', record.price, base)
                + '</div>'
                + '</div>';
        }

        /* 统一套一层 .timeline：竖直轴线由这一层画，才能连续贯通，
           而不会因为每天一个 border-left 被 margin 切成一段一段。 */
        return html ? '<div class="timeline">' + html + '</div>' : '';
    }

    function syncFavoriteButton(stockId) {
        var btn = util.el('drawerFav');
        if (!btn) return;
        var on = store.isFavorite(stockId);
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        btn.setAttribute('aria-label', on ? '取消收藏' : '收藏这只标的');
    }

    /** 把一只标的当前的数据铺进抽屉（同步前后各调一次） */
    function renderStock(stock) {
        var metrics = quote.returnsOf(stock);

        util.el('drawerName').textContent = stock.name || '未命名标的';
        util.el('drawerCode').textContent = stock.code || '--';
        syncFavoriteButton(stock.id);

        var daysWrap = util.el('statDaysWrap');
        /* 还没走到建仓日（D1）就没有成本价，「追踪 0 天」会让人以为坏了，
           直接说在等什么。 */
        var entry = quote.entryPrice(metrics.track);
        if (entry) {
            daysWrap.textContent = '追踪 ' + (metrics.validCount ? metrics.daysTracked : util.NO_DATA) + ' 天';
        } else {
            /* 「追踪 … 天」这整句在没建仓时不成立，换成一句能读懂的话 */
            daysWrap.textContent = '待建仓（D1 最低点买入）';
        }
        /* 走完 D15 就在天数后面标「已截止」：时间轴到此为止不是缺数据，
           而是这只标的的追踪窗口本来就结束了 */
        daysWrap.classList.toggle('is-ended', !!metrics.ended);

        /* 建仓价：所有「相对成本」的指标都以它为 100%。
           还没走到 D1 就没有建仓价，这一项直接不显示，
           而不是拿 D0 的收盘价冒充一个假的成本。 */
        var entryEl = util.el('statEntry');
        if (entry) {
            util.el('statEntryPrice').textContent = entry.toFixed(2);
            entryEl.hidden = false;
        } else {
            entryEl.hidden = true;
        }

        var returnEl = util.el('statReturn');
        returnEl.textContent = util.formatPercent(metrics.cumulative);
        returnEl.className = 'stat-val ' + quote.trendClass(metrics.cumulative);

        /* 最高累计：D1 起每天四格里「最高」那个百分比直接相加，口径见 quote.highCumSum */
        var highCum = quote.highCumSum(metrics.track);
        var highEl = util.el('statHigh');
        highEl.textContent = util.formatPercent(highCum);
        highEl.className = 'stat-val stat-val--sm ' + quote.trendClass(highCum);

        /* 最大回撤：按时间序维护历史峰值（最高价也参与），逐点算相对峰值的
           回撤后取最深 —— 口径见 core/quote.js 的 maxDrawdown。
           全程没跌破峰值时给 0.00%，不回填正数。
           还没走到 D1（没建仓）时不给 0%，直接说清楚在等什么。 */
        var drawdown = quote.maxDrawdown(metrics.track);
        var drawdownEl = util.el('statHighLow');
        if (drawdown === null) {
            drawdownEl.textContent = metrics.validCount ? '等待建仓日' : '等待行情';
            drawdownEl.className = 'stat-val stat-val--sm';
        } else {
            drawdownEl.textContent = util.formatPercent(drawdown);
            drawdownEl.className = 'stat-val stat-val--sm ' + quote.trendClass(drawdown);
        }

        var content = util.el('timelineContent');
        if (!metrics.track.length) {
            var emptyText = stock.syncState === 'error'
                ? '行情暂未取到。可能是接口限流或网络异常，稍后重新打开会再次尝试。'
                : '正在同步行情…';
            content.innerHTML = '<div class="empty-state">' + emptyText + '</div>';
        } else {
            content.innerHTML = timelineHtml(metrics.track)
                || '<div class="empty-state">没有可展示的有效行情记录。</div>';
        }
    }

    function open(stockId) {
        var found = store.locateStock(stockId);
        if (!found) { util.showToast('这条记录可能已被删除或更新'); return; }

        var stock = found.stock;
        var token = ++openToken;
        openStockId = stock.id;

        renderStock(stock);
        util.el('timelineContent').scrollTop = 0;

        /* 把最高累计的逐日值打到控制台，方便手算核对 */
        if (quote.printHighCum) quote.printHighCum(stock);

        overlay.classList.add('active');
        drawer.classList.add('active');

        if (!BT.market || !stock.code || stock.code === '--') return;

        BT.market.ensureSeries(stock).then(function () {
            if (token !== openToken) return;
            renderStock(stock);
            if (BT.feed) BT.feed.updateRow(stock);
        }, function () {
            if (token !== openToken) return;
            renderStock(stock);
            if (BT.feed) BT.feed.updateRow(stock);
        });
    }

    function close() {
        openToken++;
        openStockId = null;
        overlay.classList.remove('active');
        drawer.classList.remove('active');
    }

    /** 收藏只存引用：不复制标的，原分组的行情与详情继续共用 */
    function toggleFavorite() {
        var found = currentRecord();
        if (!found) { util.showToast('这条记录可能已被删除'); return; }

        var on = store.toggleFavorite(found.stock.id);
        syncFavoriteButton(found.stock.id);
        store.persist(false);
        util.showToast(on ? '已收藏到「收藏」' : '已取消收藏');

        if (BT.app && BT.app.refreshFavorites) BT.app.refreshFavorites();
    }

    /* ---------------- 编辑 ---------------- */
    /* 面板关闭有 320ms 收起动画，紧接着开下一个面板会打断动画造成闪动，
       所以统一等到动画结束（340ms）再开下一层。 */
    var NEXT_PANEL_DELAY = 340;

    function openEditor() {
        var found = currentRecord();
        if (!found) { util.showToast('这条记录可能已被删除'); return; }

        var stock = found.stock;
        var others = store.groups().filter(function (group) {
            return group.id !== found.groupId && !store.isSystemGroup(group.id);
        });

        var options = [{ value: 'date', label: '修改推荐日期' }];
        if (others.length) {
            options.push({
                value: 'group',
                label: others.length === 1 ? '移动至「' + others[0].name + '」' : '移动到其他分组'
            });
        }
        options.push({ value: 'delete', label: '删除这只标的' });

        BT.actionSheet.open({
            title: stock.name + ' · ' + (stock.code || '--'),
            options: options,
            onPick: function (value) {
                if (value === 'date') {
                    setTimeout(function () { editDate(stock); }, NEXT_PANEL_DELAY);
                } else if (value === 'group') {
                    setTimeout(function () { pickGroup(stock, others); }, NEXT_PANEL_DELAY);
                } else if (value === 'delete') {
                    setTimeout(function () { confirmDelete(stock); }, NEXT_PANEL_DELAY);
                }
            }
        });
    }

    /** 分组多于两个时先选一个目标分组（两个分组时上一步已经直接写进选项里） */
    function pickGroup(stock, others) {
        BT.actionSheet.open({
            title: '移动到分组',
            options: others.map(function (group) {
                return { value: group.id, label: group.name };
            }),
            onPick: function (groupId) {
                setTimeout(function () { moveGroup(stock, groupId); }, NEXT_PANEL_DELAY);
            }
        });
    }

    /** 换分组：日期与行情全部保留，收益口径不受影响，只是换个归属 */
    function moveGroup(stock, groupId) {
        var group = store.groupById(groupId);
        if (!group) return;

        var result = store.moveStockToGroup(stock.id, groupId);
        if (!result) { util.showToast('「' + group.name + '」里已经有同一只标的了'); return; }
        if (!result.moved) { close(); return; }

        store.persist(false);
        close();
        if (BT.app) BT.app.render();
        util.showToast('已移至「' + group.name + '」');
    }

    /** 改 D0 日期：整条 track 作废重拉，D1 / D2 自然按新基准顺延 */
    function editDate(stock) {
        var today = util.todayISO();

        BT.dateWheel.open(stock.recDate || today, function (iso) {
            if (!iso || iso === stock.recDate) return;
            if (iso > today) { util.showToast('推荐日期不能晚于今天'); return; }

            var result = store.moveStockToDate(stock.id, iso);
            if (!result) { util.showToast('这个日期下已经有同一只标的了'); return; }
            if (!result.moved) return;

            store.persist(false);
            store.setSelectedDate(iso);
            close();
            if (BT.app) BT.app.render();

            util.showToast('推荐日已改为 ' + iso + '，正在重新计算');

            if (!BT.market) return;
            BT.market.ensureSeries(result.stock, { force: true }).then(function () {
                if (BT.feed) BT.feed.updateRow(result.stock);
                if (BT.app) BT.app.updateBackToLatest();
            }, function () {
                if (BT.feed) BT.feed.updateRow(result.stock);
                util.showToast('行情暂时取不到，稍后重新打开详情会自动重试');
            });
        }, { anchor: null });
    }

    function confirmDelete(stock) {
        BT.actionSheet.open({
            title: '删除「' + stock.name + '」后无法恢复',
            tone: 'danger',
            options: [{ value: 'delete', label: '确认删除' }],
            onPick: function () {
                var removed = store.removeStock(stock.id);
                if (!removed) { util.showToast('删除失败，记录可能已不存在'); return; }

                store.persist(false);
                close();
                if (BT.app) BT.app.render();
                util.showToast('已删除「' + stock.name + '」');
            }
        });
    }

    function bindEvents() {
        if (bound) return;
        bound = true;

        overlay = util.el('drawerOverlay');
        drawer = util.el('detailDrawer');

        overlay.addEventListener('click', close);
        util.el('drawerFav').addEventListener('click', toggleFavorite);
        util.el('drawerEdit').addEventListener('click', openEditor);

        // 移动端：在抽屉头部向下拖动可关闭
        var startY = null;
        var header = drawer.querySelector('.drawer-header');
        header.addEventListener('touchstart', function (event) {
            startY = event.touches[0].clientY;
        }, { passive: true });
        header.addEventListener('touchmove', function (event) {
            if (startY === null) return;
            var dy = event.touches[0].clientY - startY;
            if (dy > 0) drawer.style.transform = 'translateY(' + dy + 'px)';
        }, { passive: true });
        header.addEventListener('touchend', function (event) {
            if (startY === null) return;
            var dy = event.changedTouches[0].clientY - startY;
            drawer.style.transform = '';
            if (dy > 90) close();
            startY = null;
        }, { passive: true });
    }

    BT.drawer = { open: open, close: close, bindEvents: bindEvents };
})(window.BT);
