// dialog.js — свои окна вместо alert / confirm / prompt (в программе браузерные окна
// выглядят чужими: «dbr.app says», без темы). Классический скрипт: им пользуются и модули,
// и классические logviewer.js / logviewer-tools.js — через window.dbrDialog.
//
//   dbrDialog.alert(text)              → Promise<void>
//   dbrDialog.confirm(text, {ok, danger}) → Promise<boolean>
//   dbrDialog.prompt(text, value)      → Promise<string | null>   (null — отмена)
//
// Окна идут по очереди: следующее откроется, когда закроют предыдущее.

(function () {
  "use strict";

  const tr = (ru, en) => (window.I18N ? window.I18N.tr(ru, en) : ru);
  let queue = Promise.resolve();

  function open({ text, input, value, ok, cancel, danger }) {
    return new Promise(resolve => {
      const back = document.createElement("div");
      back.className = "dlg-backdrop";
      const box = document.createElement("div");
      box.className = "dlg";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");

      const msg = document.createElement("div");
      msg.className = "dlg-text";
      msg.textContent = text;
      box.appendChild(msg);

      let field = null;
      if (input) {
        field = document.createElement("input");
        field.type = "text";
        field.className = "dlg-input";
        field.value = value || "";
        box.appendChild(field);
      }

      const row = document.createElement("div");
      row.className = "dlg-buttons";
      const okBtn = document.createElement("button");
      okBtn.type = "button";
      okBtn.className = danger ? "danger" : "primary";
      okBtn.textContent = ok || "OK";
      let cancelBtn = null;
      if (cancel) {
        cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.textContent = cancel;
        row.appendChild(cancelBtn);
      }
      row.appendChild(okBtn);
      box.appendChild(row);
      back.appendChild(box);

      const prevFocus = document.activeElement;
      const close = result => {
        document.removeEventListener("keydown", onKey, true);
        back.remove();
        if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch (e) {}
        resolve(result);
      };
      const accept = () => close(input ? field.value : true);
      const reject = () => close(input ? null : false);

      function onKey(e) {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel ? reject() : accept(); }
        else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); accept(); }
        else if (e.key === "Tab") {
          // фокус не уходит из окна
          const items = [field, cancelBtn, okBtn].filter(Boolean);
          const i = items.indexOf(document.activeElement);
          e.preventDefault();
          items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length].focus();
        }
      }

      okBtn.onclick = accept;
      if (cancelBtn) cancelBtn.onclick = reject;
      document.addEventListener("keydown", onKey, true);
      document.body.appendChild(back);
      if (field) { field.focus(); field.select(); } else okBtn.focus();
    });
  }

  function enqueue(opts) {
    const p = queue.then(() => open(opts));
    queue = p.catch(() => {});
    return p;
  }

  window.dbrDialog = {
    alert: text => enqueue({ text: String(text), ok: "OK" }),
    confirm: (text, o = {}) => enqueue({ text: String(text), ok: o.ok || tr("Да", "Yes"), cancel: tr("Отмена", "Cancel"), danger: !!o.danger }),
    prompt: (text, value = "") => enqueue({ text: String(text), input: true, value, ok: "OK", cancel: tr("Отмена", "Cancel") }),
  };
})();
