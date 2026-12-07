// i18n.js — переключатель языка RU / EN. Классический скрипт, грузится в <head>
// раньше всех: его используют и модули (app.js и др.), и классический logviewer.js.
//
// Как переводить:
//  • Статика в HTML: русский текст пишется как обычно, английский — в атрибуте
//      <button data-en="Knock">Кнок</button>
//    Для атрибутов: data-en-title, data-en-placeholder (русский — в самом title/placeholder).
//    Если внутри элемента есть другие элементы (input, span со значением) —
//    переводимый текст оборачивается в свой <span data-en="…">.
//  • Длинные тексты (справка, документация): два блока с data-lang="ru" / data-lang="en",
//    лишний скрывает CSS (style.css, правило по html[lang]).
//  • Строки в JS: tr("русский", "english").
//
// Смена языка — на лету: статика переключается сразу, модули слушают событие
// "langchange" и перерисовывают то, что показывают (таблицы, статусы, списки).

(function () {
  "use strict";

  const KEY = "dbr:lang";
  const ATTRS = ["title", "placeholder"];

  let lang = "ru";
  // Внутри DBR Performance программа только на русском — калькуляторы тоже
  const embedded = !!(window.chrome && window.chrome.webview);
  if (!embedded) try { lang = localStorage.getItem(KEY) === "en" ? "en" : "ru"; } catch (e) {}
  document.documentElement.lang = lang;

  function tr(ru, en) {
    return lang === "en" && en != null ? en : ru;
  }

  function apply(root) {
    root = root || document;

    root.querySelectorAll("[data-en]").forEach(el => {
      // Русский оригинал запоминаем при первом проходе — он и есть исходная разметка
      if (el.dataset.ru === undefined) el.dataset.ru = el.innerHTML;
      el.innerHTML = lang === "en" ? el.dataset.en : el.dataset.ru;
    });

    ATTRS.forEach(attr => {
      const enKey = "en" + attr[0].toUpperCase() + attr.slice(1); // data-en-title → dataset.enTitle
      const ruKey = "ru" + attr[0].toUpperCase() + attr.slice(1);
      root.querySelectorAll(`[data-en-${attr}]`).forEach(el => {
        if (el.dataset[ruKey] === undefined) el.dataset[ruKey] = el.getAttribute(attr) || "";
        el.setAttribute(attr, lang === "en" ? el.dataset[enKey] : el.dataset[ruKey]);
      });
    });

    const toggle = document.getElementById("langToggle");
    if (toggle) {
      toggle.textContent = lang === "en" ? "EN" : "RU";
      toggle.title = lang === "en" ? "Язык: English → переключить на русский" : "Language: Русский → switch to English";
    }
  }

  function setLang(next) {
    if (next !== "ru" && next !== "en") return;
    if (embedded) return;
    if (next === lang) return;
    lang = next;
    try { localStorage.setItem(KEY, lang); } catch (e) {}
    document.documentElement.lang = lang;
    apply(document);
    window.dispatchEvent(new CustomEvent("langchange", { detail: lang }));
  }

  // Локаль для дат и чисел
  function locale() {
    return lang === "en" ? "en-GB" : "ru-RU";
  }

  window.I18N = {
    tr, apply, setLang, locale,
    get lang() { return lang; }
  };
  window.tr = tr;

  document.addEventListener("DOMContentLoaded", () => {
    apply(document);
    const toggle = document.getElementById("langToggle");
    if (toggle) toggle.addEventListener("click", () => setLang(lang === "en" ? "ru" : "en"));
  });

  // Другая вкладка сменила язык — подхватываем
  window.addEventListener("storage", e => {
    if (e.key === KEY && e.newValue) setLang(e.newValue === "en" ? "en" : "ru");
  });
})();
