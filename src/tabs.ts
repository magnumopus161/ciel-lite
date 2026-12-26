// Tabs for the settings dialog: arrow keys move between them, and a field that
// fails validation brings its tab to the front.
export function initTabs(root: HTMLElement) {
  const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const panel = (tab: HTMLButtonElement) => document.getElementById(tab.getAttribute("aria-controls")!)!;

  function select(chosen: HTMLButtonElement) {
    for (const tab of tabs) {
      const on = tab === chosen;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      panel(tab).hidden = !on;
    }
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const next = tabs[(index + step + tabs.length) % tabs.length];
      select(next);
      next.focus();
    });
  });

  root.addEventListener(
    "invalid",
    (event) => {
      const owner = tabs.find((tab) => panel(tab).contains(event.target as Node));
      if (owner) select(owner);
    },
    true,
  );
  select(tabs[0]);
  return { first: () => select(tabs[0]) };
}
