/* ============================================================
   features/search.js — 全局检索
   ------------------------------------------------------------
   Dock 上加号左边那颗放大镜：点开一个全屏检索层，
   键盘自动拉起，按名称 / 代码检索**所有分组**的标的。

   结果按「分组 · 录入日期」聚成分节：
     · 同一天录入的一批推荐天然是一组，节头一次说清组名和日期，
       卡片就不用每个都重复一遍 —— 信息密度降下来，列表更透气；
     · 节按分组顺序排，节内日期新的在上；
     · 卡片三段式：名称/代码 · 股价（随当日涨跌着色）· 今日/累计。
       股价取自 quote.lastPriceOf，与列表行同一支笔。

   呈现方式仍是「覆盖层」而不是新页面：检索是一次临时查询，
   过滤只发生在展示层，store 一个字段都不动；
   点结果直接开详情抽屉，返回时检索层还在，继续搜下一只。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var store = BT.store;
    var quote = BT.quote;

    var root = null;      // 全屏遮罩层
    var input = null;
    var listEl = null;
    var countEl = null;
    var clearBtn = null;
    var bound = false;
    var open = false;
    var SEARCH_PAGE_SIZE = 100;
    var searchItems = [];
    var searchRendered = 0;

    /* ---------------- 过滤 ---------------- */
    function matches(stock, q) {
        var name = String(stock.name || '').toLowerCase();
        var code = String(stock.code || '');
        return name.indexOf(q) >= 0 || code.indexOf(q) >= 0;
    }

    /** 命中的扁平清单 → 按「分组 · 日期」聚成分节。
        节序 = 分组的既定顺序（与菜单一致），节内日期新的在上。 */
    function sectionsOf(entries) {
        var order = {};
        store.groups().forEach(function (group, i) { order[group.id] = i; });

        var map = {};
        var keys = [];
        entries.forEach(function (entry) {
            var key = entry.groupId + '|' + entry.date;
            if (!map[key]) {
                map[key] = { groupId: entry.groupId, date: entry.date, items: [] };
                keys.push(key);
            }
            map[key].items.push(entry.stock);
        });

        keys.sort(function (a, b) {
            var ga = map[a], gb = map[b];
            var da = order[ga.groupId] !== undefined ? order[ga.groupId] : 99;
            var db = order[gb.groupId] !== undefined ? order[gb.groupId] : 99;
            if (da !== db) return da - db;
            /* 日期倒序：YYYY-MM-DD 字符串比较天然正确 */
            return ga.date < gb.date ? 1 : (ga.date > gb.date ? -1 : 0);
        });

        return keys.map(function (key) { return map[key]; });
    }

    /* ---------------- 渲染 ---------------- */
    function rowHtml(stock) {
        var esc = util.escapeHTML;
        var m = quote.returnsOf(stock);
        var price = quote.lastPriceOf(stock);
        /* 已走完 D15 的，「今日」其实是截止日的涨跌，标签要诚实 */
        var dayLabel = m.ended ? 'D15' : '今日';
        var cumLabel = m.daysTracked > 0 ? 'D' + m.daysTracked + '累计' : '累计';

        return '<button type="button" class="search-item" data-sid="' + esc(stock.id) + '"'
            + ' aria-label="查看 ' + esc(stock.name || '') + ' 详情">'
            + '<span class="si-main">'
            + '<span class="si-name">' + esc(stock.name || '未命名标的') + '</span>'
            + '<span class="si-sub">' + esc(stock.code || '')
            + (stock.industry ? ' <i class="si-industry">' + esc(stock.industry) + '</i>' : '')
            + '</span>'
            + '</span>'
            + '<span class="si-price">'
            + '<span class="si-price-val ' + quote.trendClass(m.today) + '">'
            + (price === null ? util.NO_DATA : price.toFixed(2)) + '</span>'
            + '<span class="si-price-label">股价</span>'
            + '</span>'
            + '<span class="si-perf">'
            + '<span class="si-val ' + quote.trendClass(m.today) + '">' + util.formatPercent(m.today) + '<i>' + dayLabel + '</i></span>'
            + '<span class="si-val ' + quote.trendClass(m.cumulative) + '">' + util.formatPercent(m.cumulative) + '<i>' + cumLabel + '</i></span>'
            + '</span>'
            + '</button>';
    }

    function sectionHtml(section) {
        var esc = util.escapeHTML;
        var group = store.groupById(section.groupId);
        var name = group ? group.name : '已删除的分组';

        return '<div class="search-section">'
            + '<div class="search-head">'
            + '<span class="sh-group">' + esc(name) + '</span>'
            + '<span class="sh-meta">' + esc(section.date) + ' · ' + (section.total || section.items.length) + ' 只</span>'
            + '</div>'
            + section.items.map(rowHtml).join('')
            + '</div>';
    }

    function renderSearchPage() {
        var allSections = sectionsOf(searchItems);
        var remaining = searchRendered;
        var visibleSections = [];

        allSections.forEach(function (section) {
            if (remaining <= 0) return;
            var count = Math.min(section.items.length, remaining);
            visibleSections.push({
                groupId: section.groupId,
                date: section.date,
                items: section.items.slice(0, count),
                total: section.items.length
            });
            remaining -= count;
        });

        var scrollTop = listEl.scrollTop;
        listEl.innerHTML = visibleSections.map(sectionHtml).join('');
        if (searchRendered < searchItems.length) {
            var label = '加载更多 · 已显示 ' + searchRendered + ' / ' + searchItems.length;
            listEl.insertAdjacentHTML('beforeend', '<button class="list-more search-more" type="button" aria-label="'
                + label + '">' + label + '</button>');
        }
        listEl.scrollTop = scrollTop;
    }

    function renderResults(query) {
        var q = String(query || '').trim().toLowerCase();

        if (!q) {
            searchItems = [];
            searchRendered = 0;
            countEl.textContent = '';
            listEl.innerHTML = '<p class="search-empty">输入名称或代码，检索全部分组</p>';
            return;
        }

        searchItems = store.allStocks().filter(function (entry) {
            return matches(entry.stock, q);
        });
        var sectionCount = sectionsOf(searchItems).length;
        searchRendered = Math.min(SEARCH_PAGE_SIZE, searchItems.length);

        countEl.textContent = searchItems.length
            ? '找到 ' + searchItems.length + ' 条 · ' + sectionCount + ' 个分组日期'
            : '';

        if (!searchItems.length) {
            listEl.innerHTML = '<p class="search-empty">没有匹配的标的</p>';
            return;
        }
        renderSearchPage();
    }

    /* ---------------- 开关 ---------------- */
    function setOpen(on) {
        on = !!on;
        if (on === open) return;
        open = on;

        if (on && !root) build();
        if (!root) return;

        root.hidden = !on;
        /* 下一帧再加 open 类，transition 才播得出来 */
        if (on) {
            requestAnimationFrame(function () { root.classList.add('open'); });
            input.value = '';
            renderResults('');
            /* 焦点必须在点击手势的同一任务里给出，iOS 键盘才会拉起 */
            input.focus();
        } else {
            root.classList.remove('open');
            input.blur();
        }
    }

    function build() {
        root = document.createElement('div');
        root.className = 'search-layer';
        root.hidden = true;
        root.innerHTML = '<div class="search-bar">'
            + '<svg class="icon" aria-hidden="true"><use href="#i-search"></use></svg>'
            + '<input type="search" id="searchInput" placeholder="搜索名称 / 代码"'
            + ' autocomplete="off" autocapitalize="none" spellcheck="false"'
            + ' aria-label="搜索全部分组的股票">'
            + '<button type="button" class="search-clear" aria-label="清空" hidden>'
            + '<svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button>'
            + '<button type="button" class="search-cancel">取消</button>'
            + '</div>'
            + '<div class="search-meta"><span id="searchCount"></span></div>'
            + '<div class="search-list" id="searchList"></div>';
        document.body.appendChild(root);

        input = root.querySelector('#searchInput');
        listEl = root.querySelector('#searchList');
        countEl = root.querySelector('#searchCount');
        clearBtn = root.querySelector('.search-clear');

        input.addEventListener('input', function () {
            clearBtn.hidden = !input.value;
            renderResults(input.value);
        });
        clearBtn.addEventListener('click', function () {
            input.value = '';
            clearBtn.hidden = true;
            renderResults('');
            input.focus();
        });
        /* 回车收起键盘，检索是即时的，不需要「提交」这个动作 */
        input.addEventListener('keydown', function (event) {
            if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                input.blur();
            }
        });

        root.addEventListener('click', function (event) {
            if (event.target.closest('.search-cancel')) { setOpen(false); return; }
            var more = event.target.closest('.search-more');
            if (more) {
                searchRendered = Math.min(searchRendered + SEARCH_PAGE_SIZE, searchItems.length);
                renderSearchPage();
                return;
            }
            var item = event.target.closest('.search-item');
            if (item) {
                setOpen(false);
                if (BT.drawer) BT.drawer.open(item.dataset.sid);
            }
        });
    }

    /* ---------------- 对外 ---------------- */
    function bindEvents() {
        if (bound) return;
        bound = true;

        var btn = util.el('searchBtn');
        if (!btn) return;
        btn.addEventListener('click', function (event) {
            event.stopPropagation();
            /* 分组菜单开着时先收起，避免两层浮层叠在一起 */
            if (BT.groups && BT.groups.isOpen && BT.groups.isOpen()) BT.groups.close();
            setOpen(true);
        });

        document.addEventListener('keydown', function (event) {
            if (open && event.key === 'Escape') setOpen(false);
        });
    }

    BT.search = {
        bindEvents: bindEvents,
        close: function () { setOpen(false); },
        isOpen: function () { return open; }
    };
})(window.BT);
