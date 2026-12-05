/* ============================================================
   app.js — 编排层：串起数据、视图与交互
   启动顺序：store.init() → 绑定事件 → 首屏 render()
   底部只有「分组」与「添加」；时间定位统一走右上角日期胶囊。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var store = BT.store;

    var SCROLL_HINT = 600;   // 滚动超过这个距离就出现「回到最新」
    var tab = 'feed';        // feed / stats

    function scroller() { return util.el('appContent'); }

    /* ---------------- 顶部日期胶囊 ---------------- */
    function updateToolbar() {
        var pill = util.el('datePill');
        if (!pill) return;
        util.el('datePillText').textContent = store.state.selectedDate || '选择日期';
    }

    /* ---------------- 回到最新 ---------------- */
    function updateBackToLatest() {
        var btn = util.el('backToLatest');
        var box = scroller();
        if (!btn || !box) return;

        if (tab !== 'feed' || store.activeGroupId() === store.FAVORITES_ID) {
            btn.classList.remove('visible');
            return;
        }

        var isOldDate = store.state.dates.length > 0 && store.state.selectedDate !== store.state.dates[0];
        var scrolled = box.scrollTop > SCROLL_HINT;
        btn.classList.toggle('visible', isOldDate || scrolled);
    }

    function goToLatest() {
        if (!store.state.dates.length) { util.showToast('暂无历史记录'); return; }
        store.setSelectedDate(store.state.dates[0]);
        render({ scrollActive: true });
    }

    /* ---------------- 主渲染 ---------------- */
    /** 与 radar_split_mobile 的 syncGlider 同源：高亮块精确覆盖当前标签 */
    function syncGlider() {
        var glider = util.el('tabGlider');
        var tabs = util.el('bottomTabs');
        if (!glider || !tabs) return;
        var activeBtn = tabs.querySelector('.tab.active');
        if (!activeBtn) return;
        var tr = tabs.getBoundingClientRect();
        var br = activeBtn.getBoundingClientRect();
        if (!br.width) return;
        glider.style.width = br.width + 'px';
        glider.style.transform = 'translateX(' + (br.left - tr.left) + 'px)';
    }

    function syncTabButtons() {
        var statsBtn = util.el('statsTab');
        var groupBtn = util.el('groupBtn');
        var fab = util.el('fabAdd');
        var searchBtn = util.el('searchBtn');

        if (statsBtn) {
            statsBtn.classList.toggle('active', tab === 'stats');
            statsBtn.setAttribute('aria-selected', tab === 'stats' ? 'true' : 'false');
        }
        if (groupBtn) {
            groupBtn.classList.toggle('active', tab === 'feed');
            groupBtn.setAttribute('aria-selected', tab === 'feed' ? 'true' : 'false');
        }
        if (fab) fab.classList.toggle('is-hidden', tab !== 'feed');
        if (searchBtn) searchBtn.classList.toggle('is-hidden', tab !== 'feed');
        syncGlider();
    }

    function render(options) {
        options = options || {};

        BT.sidebar.render({ scrollActive: !!options.scrollActive });
        BT.groups.render();
        updateToolbar();
        syncTabButtons();

        if (tab === 'stats') {
            BT.feed.teardown();
            BT.stats.render();
        } else {
            BT.stats.teardown();
            /* expandDate：撤销删除后把原来展开的那张卡重新展开，
               否则重组列表时会默认展开最新一天，用户会丢失上下文 */
            BT.feed.resetTo(store.state.selectedDate, options.expandDate);
        }
        updateBackToLatest();

        if (!options.keepScroll) scroller().scrollTop = 0;
    }

    /** 详情页收藏/取消收藏后刷新列表；其他分组只更新分组菜单里的只数 */
    function refreshFavorites() {
        if (store.activeGroupId() === store.FAVORITES_ID) {
            render({ keepScroll: true });
        } else if (BT.groups) {
            BT.groups.render();
        }
    }

    /** Dock 只负责切页：重复点当前标签不做任何事，和参考项目一致 */
    function setTab(next) {
        if (next !== 'feed' && next !== 'stats') return;
        if (tab === next) return;
        if (BT.groups && BT.groups.isOpen()) BT.groups.close();
        tab = next;
        render();
    }

    /* ---------------- 事件绑定（只在启动时执行一次） ---------------- */
    function bindGlobalEvents() {
        util.el('datePill').addEventListener('click', BT.calendar.open);
        util.el('backToLatest').addEventListener('click', goToLatest);
        util.el('statsTab').addEventListener('click', function () { setTab('stats'); });
        scroller().addEventListener('scroll', updateBackToLatest, { passive: true });

        document.addEventListener('keydown', function (event) {
            if (event.key !== 'Escape') return;
            // 浮层按层级从高到低关闭：分组设置页 → 分组菜单 → 动作面板 → 达标明细 → 滚轮 → 日历 → 抽屉 → 录入
            if (BT.groups.isSettingsOpen()) { BT.groups.close(); return; }
            if (BT.groups.isOpen()) { BT.groups.close(); return; }
            if (BT.actionSheet.isOpen()) { BT.actionSheet.close(); return; }
            if (BT.levelSheet.isOpen()) { BT.levelSheet.close(); return; }
            if (BT.dateWheel.isOpen()) { BT.dateWheel.close(); return; }
            BT.importShot.close();
            BT.calendar.close();
            BT.drawer.close();
            BT.addStock.close();
        });

        // 断点切换时补建/重建侧边栏；任何宽度变化都重新对齐滑动指示器
        var lastDesktop = window.matchMedia('(min-width: 768px)').matches;
        window.addEventListener('resize', function () {
            syncGlider();
            var nowDesktop = window.matchMedia('(min-width: 768px)').matches;
            if (nowDesktop === lastDesktop) return;
            lastDesktop = nowDesktop;
            if (nowDesktop) BT.sidebar.render();
        }, { passive: true });
    }

    /* ---------------- 行情自动刷新 ----------------
       交易时段每 3 分钟重拉一次当前列表，收盘后再补 30 分钟，
       确保当天那根 K 线落地；切到后台时跳过，不浪费请求。 */
    var REFRESH_INTERVAL = 180000;

    function inRefreshWindow(now) {
        var d = now || new Date();
        var day = d.getDay();
        if (day === 0 || day === 6) return false;
        var minutes = d.getHours() * 60 + d.getMinutes();
        return (minutes >= 555 && minutes <= 700)     // 9:15–11:40
            || (minutes >= 770 && minutes <= 935);    // 12:50–15:35
    }

    function autoRefresh() {
        if (document.hidden) return;
        if (!inRefreshWindow()) return;
        if (BT.feed) BT.feed.refreshVisible();
    }

    function startAutoRefresh() {
        setInterval(autoRefresh, REFRESH_INTERVAL);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) autoRefresh();
        }, { passive: true });
    }

    /* ---------------- 启动 ---------------- */
    function start() {
        BT.calendar.bindEvents();
        BT.drawer.bindEvents();
        BT.addStock.bindEvents();
        BT.importShot.bindEvents();
        BT.importer.bindEvents();
        BT.sidebar.bindEvents();
        BT.groups.bindEvents();
        BT.search.bindEvents();
        BT.feed.bindEvents();
        BT.stats.bindEvents();
        bindGlobalEvents();
        startAutoRefresh();

        store.init().then(function () {
            render();
            requestAnimationFrame(syncGlider);

            if (store.state.legacyCleared) {
                util.showToast('旧版演示数据已清除，现在只显示真实行情');
            }
        }).catch(function (error) {
            console.error('[BackTrack] 初始化失败', error);
            util.showToast('数据加载失败，请刷新页面重试');
        });
    }

    BT.app = {
        render: render,
        setTab: setTab,
        activeTab: function () { return tab; },
        refreshFavorites: refreshFavorites,
        goToLatest: goToLatest,
        updateBackToLatest: updateBackToLatest
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})(window.BT);
