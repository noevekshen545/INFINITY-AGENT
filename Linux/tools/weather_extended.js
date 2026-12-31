// Создано агентом INFINITY-AGENT 2026-12-23T17:17:27.670Z
const WMO = {
  0: ["Ясно", "☀️"],
  1: ["Преимущественно ясно", "🌤️"],
  2: ["Переменная облачность", "⛅"],
  3: ["Пасмурно", "☁️"],
  45: ["Туман", "🌫️"],
  48: ["Изморозь", "🌫️"],
  51: ["Слабая морось", "🌦️"],
  53: ["Морось", "🌦️"],
  55: ["Сильная морось", "🌧️"],
  61: ["Небольшой дождь", "🌦️"],
  63: ["Дождь", "🌧️"],
  65: ["Сильный дождь", "🌧️"],
  71: ["Небольшой снег", "🌨️"],
  73: ["Снег", "🌨️"],
  75: ["Сильный снег", "❄️"],
  77: ["Снежные зёрна", "🌨️"],
  80: ["Кратковременный дождь", "🌦️"],
  81: ["Ливневый дождь", "🌧️"],
  82: ["Сильный ливень", "⛈️"],
  85: ["Снегопад", "🌨️"],
  86: ["Сильный снегопад", "❄️"],
  95: ["Гроза", "⛈️"],
  96: ["Гроза с градом", "⛈️"],
  99: ["Сильная гроза с градом", "⛈️"]
};
const DIRS = ["С", "СВ", "В", "ЮВ", "Ю", "ЮЗ", "З", "СЗ"];
const WD = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

async function getJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

function windDir(deg) {
  return DIRS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}

function dayLabel(iso, i) {
  if (i === 0) return "Сегодня";
  if (i === 1) return "Завтра";
  const d = new Date(iso + "T00:00:00");
  return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")} (${WD[d.getDay()]})`;
}

module.exports = {
  name: "weather_extended",
  description:
    "Расширенный прогноз погоды по городу: текущие условия, прогноз на 1–7 дней и почасовой на сегодня. Данные Open-Meteo.",
  parameters: {
    type: "object",
    properties: {
      city: { type: "string", description: "Название города, например «Москва» или «London»" },
      days: { type: "number", description: "Дней прогноза, 1–7 (по умолчанию 3)" },
      hourly: { type: "boolean", description: "Показывать почасовой прогноз на сегодня (по умолчанию true)" }
    },
    required: ["city"]
  },
  async execute(args) {
    const city = String(args && args.city ? args.city : "").trim();
    if (!city) return "Ошибка: укажи город (аргумент city).";
    const days = Math.max(1, Math.min(7, Math.round(Number(args.days) || 3)));
    const withHourly = args.hourly === undefined ? true : !!args.hourly;

    let geo;
    try {
      geo = await getJSON(
        "https://geocoding-api.open-meteo.com/v1/search?name=" +
          encodeURIComponent(city) + "&count=1&language=ru&format=json"
      );
    } catch (e) {
      return "Ошибка поиска города: " + e.message;
    }
    if (!geo.results || !geo.results.length) return `Город «${city}» не найден. Проверь название.`;
    const g = geo.results[0];
    const place = [g.name, g.admin1, g.country].filter(Boolean).join(", ");

    let url =
      "https://api.open-meteo.com/v1/forecast?latitude=" + g.latitude + "&longitude=" + g.longitude +
      "&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_direction_10m" +
      "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,sunrise,sunset" +
      "&timezone=auto&forecast_days=" + days;
    if (withHourly) url += "&hourly=temperature_2m,precipitation_probability";

    let f;
    try {
      f = await getJSON(url);
    } catch (e) {
      return "Ошибка получения прогноза: " + e.message;
    }
    if (!f || !f.current || !f.daily) return "API погоды вернул неожиданный ответ.";

    const cur = f.current;
    const d = f.daily;
    const wmo = (code) => WMO[code] || ["Неизвестно (" + code + ")", "❔"];

    const lines = [];
    lines.push(`# Погода: ${place}`);
    const [curDesc, curIcon] = wmo(cur.weather_code);
    lines.push(
      `**Сейчас:** ${curIcon} ${curDesc}, ${Math.round(cur.temperature_2m)}°C (ощущается как ${Math.round(cur.apparent_temperature)}°C)`
    );
    lines.push(
      `Влажность: ${cur.relative_humidity_2m}% · Ветер: ${cur.wind_speed_10m} км/ч, ${windDir(cur.wind_direction_10m)} · Осадки: ${cur.precipitation} мм`
    );
    lines.push("");
    lines.push(`## Прогноз на ${days} ${days === 1 ? "день" : days < 5 ? "дня" : "дней"}`);
    lines.push("| День | Погода | Макс | Мин | Осадки | Вероятность | Ветер (макс) |");
    lines.push("|---|---|---|---|---|---|---|");
    for (let i = 0; i < d.time.length; i++) {
      const [desc, icon] = wmo(d.weather_code[i]);
      lines.push(
        `| ${dayLabel(d.time[i], i)} | ${icon} ${desc} | ${Math.round(d.temperature_2m_max[i])}° | ${Math.round(d.temperature_2m_min[i])}° | ${d.precipitation_sum[i]} мм | ${d.precipitation_probability_max[i] != null ? d.precipitation_probability_max[i] + "%" : "—"} | ${d.wind_speed_10m_max[i]} км/ч |`
      );
    }
    if (d.sunrise && d.sunset && d.sunrise[0]) {
      lines.push("");
      lines.push(`Сегодня: восход ${d.sunrise[0].slice(11)} · закат ${d.sunset[0].slice(11)}`);
    }
    if (withHourly && f.hourly) {
      const today = d.time[0];
      const parts = [];
      for (let i = 0; i < f.hourly.time.length && parts.length < 12; i++) {
        if (f.hourly.time[i].startsWith(today)) {
          const hh = f.hourly.time[i].slice(11, 16);
          const t = Math.round(f.hourly.temperature_2m[i]);
          const p = f.hourly.precipitation_probability ? f.hourly.precipitation_probability[i] : null;
          parts.push(`${hh} ${t > 0 ? "+" : ""}${t}°${p != null ? " (" + p + "%)" : ""}`);
        }
      }
      if (parts.length) {
        lines.push("");
        lines.push(`**Почасово (сегодня):** ${parts.join(" · ")}`);
      }
    }
    lines.push("");
    lines.push("_Данные: Open-Meteo_");
    return lines.join("\n");
  }
};