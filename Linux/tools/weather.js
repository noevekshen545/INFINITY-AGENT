// Создано агентом INFINITY-AGENT 2026-12-23T17:14:35.054Z
/**
 * weather — погода по названию города (Open-Meteo, без API-ключа).
 * 1) Геокодинг города -> координаты
 * 2) Текущая погода + дневной прогноз
 */
const WMO = {
  0: 'ясно', 1: 'преимущественно ясно', 2: 'переменная облачность', 3: 'пасмурно',
  45: 'туман', 48: 'изморозь',
  51: 'лёгкая морось', 53: 'морось', 55: 'сильная морось',
  56: 'ледяная морось', 57: 'сильная ледяная морось',
  61: 'слабый дождь', 63: 'дождь', 65: 'ливень',
  66: 'ледяной дождь', 67: 'сильный ледяной дождь',
  71: 'слабый снег', 73: 'снег', 75: 'сильный снег', 77: 'снежные зёрна',
  80: 'кратковременный дождь', 81: 'ливневые дожди', 82: 'сильный ливень',
  85: 'снежные ливни', 86: 'сильные снежные ливни',
  95: 'гроза', 96: 'гроза с градом', 99: 'гроза с сильным градом'
};

function wmo(code) {
  return WMO[code] ?? `код ${code}`;
}

async function j(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'infinity-agent-weather/1.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} при запросе ${url}`);
  return res.json();
}

module.exports = {
  name: 'weather',
  description: 'Погода в городе: текущие условия и прогноз на несколько дней (Open-Meteo).',
  parameters: {
    "type": "object",
    "properties": {
        "city": {
            "type": "string",
            "description": "Название города, например \"Москва\" или \"London\""
        },
        "days": {
            "type": "number",
            "description": "Дней прогноза (1–7), по умолчанию 3"
        }
    },
    "required": [
        "city"
    ]
},

  async execute(args = {}) {
    const city = String(args.city || '').trim();
    if (!city) return 'Ошибка: укажи город (параметр city).';

    const days = Math.min(Math.max(Math.round(args.days ?? 3), 1), 7);

    // 1. Геокодинг
    const geo = await j(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=ru&format=json`
    );
    if (!geo.results || !geo.results.length) {
      return `Город «${city}» не найден. Проверь название (можно по-английски).`;
    }
    const place = geo.results[0];
    const country = [place.admin1, place.country].filter(Boolean).join(', ');
    const where = `${place.name}${country ? ', ' + country : ''}`;

    // 2. Погода
    const w = await j(
      `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
      `&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,precipitation,weather_code` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max` +
      `&timezone=auto&forecast_days=${days}`
    );

    const c = w.current;
    const lines = [];
    lines.push(`Погода в ${where} (${w.timezone})`);
    lines.push(`Сейчас: ${wmo(c.weather_code)}, ${c.temperature_2m}°C (ощущается как ${c.apparent_temperature}°C), ` +
      `влажность ${c.relative_humidity_2m}%, ветер ${c.wind_speed_10m} км/ч, осадки ${c.precipitation} мм`);

    if (w.daily && w.daily.time && w.daily.time.length) {
      lines.push('Прогноз:');
      for (let i = 0; i < w.daily.time.length; i++) {
        const d = w.daily;
        lines.push(
          `  ${d.time[i]}: ${wmo(d.weather_code[i])}, ${d.temperature_2m_min[i]}…${d.temperature_2m_max[i]}°C, ` +
          `вероятность осадков ${d.precipitation_probability_max[i]}%, ветер до ${d.wind_speed_10m_max[i]} км/ч`
        );
      }
    }
    return lines.join('\n');
  }
};