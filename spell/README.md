# מילון לבדיקת איות

`he.dat` הוא מילון עברי ארוז לבדיקת איות בדפדפן. הוא **לא** חלק מהקוד של האתר, ויש לו רישיון משלו:

- רשימת המילים: Hspell 1.4 – Copyright (C) 2000-2017 Nadav Har'El and Dan Kenigsberg, ברישיון **GNU AGPL v3** (http://hspell.ivrix.org.il), דרך החבילה `dictionary-he` 2.0.0. הקובץ `he.dat` מופץ באותו רישיון (https://www.gnu.org/licenses/agpl-3.0.html).
- שכיחות של מילים (לסדר ההצעות): wordfreq של Robyn Speer, הנתונים ברישיון CC BY-SA 4.0.
- שינויים (27.12.2026): נוספו מילים חדשות, שמות ומושגים מבית הספר, ורשימה של טעויות נפוצות – `tools/spell/words.py`.

לבנות מחדש: `npm pack dictionary-he`, לפתוח, `pip install wordfreq`, ואז `HSPELL=<התיקייה> python tools/spell/build.py`. אחרי שינוי – להעלות את המספר ב-`SP_DATA` שב-app.js.
