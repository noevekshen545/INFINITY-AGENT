// Создано агентом INFINITY-AGENT; обновлено: OCR через встроенный Tesseract (rus+eng), фолбэк — WinRT-скрипт
module.exports = {
  name: 'ocr_image',
  description: 'Распознаёт текст на изображении (OCR): сначала через Tesseract (в автономной сборке — встроенный, языки rus+eng), иначе через локальный WinRT-скрипт _ocr_winrt.py. Вызывай, когда нужно извлечь текст из картинки (png/jpg/jpeg/bmp/jfif/webp) по пути на диске.',
  parameters: {
    "type": "object",
    "properties": {
        "image_path": {
            "type": "string",
            "description": "Абсолютный или относительный путь к файлу изображения"
        },
        "script_path": {
            "type": "string",
            "description": "Путь к WinRT-скрипту OCR (необязательно; используется только если Tesseract недоступен)"
        },
        "python_path": {
            "type": "string",
            "description": "Путь к интерпретатору python для WinRT-скрипта (по умолчанию подбирается автоматически)"
        },
        "lang": {
            "type": "string",
            "description": "Язык распознавания (для Tesseract: например rus+eng, eng, rus)"
        },
        "timeout_ms": {
            "type": "number",
            "description": "Таймаут выполнения в мс (по умолчанию 120000)"
        }
    },
    "required": [
        "image_path"
    ]
},
  async execute(args, ctx) {
    const { execFile } = require('child_process');
    const fs = require('fs');
    const path = require('path');

    const root = (ctx && ctx.root) || process.cwd();
    const imagePath = args.image_path;
    if (!imagePath || !String(imagePath).trim()) return 'Ошибка: не указан image_path.';

    const absImage = path.isAbsolute(imagePath) ? imagePath : path.resolve(root, imagePath);
    if (!fs.existsSync(absImage)) return 'Ошибка: файл изображения не найден: ' + absImage;
    const timeout = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 120000;

    // --- 1) Tesseract (встроенный или системный): основной путь, работает офлайн на Windows и Linux ---
    let tessError = '';
    try {
      const ocr = require(path.join(__dirname, '..', 'src', 'ocr'));
      const res = await ocr.runOcr(absImage, { lang: args.lang || '', tsv: false, timeoutMs: timeout });
      if (res && res.ok) {
        if (res.text) return res.text;
        return 'OCR вернул пустой результат. Текст не распознан.';
      }
      tessError = (res && res.error) || '';
    } catch (e) { tessError = (e && e.message) || String(e); }

    // --- 2) Фолбэк: WinRT-скрипт _ocr_winrt.py (если есть) ---
    let script = args.script_path;
    if (script) script = path.isAbsolute(script) ? script : path.resolve(root, script);
    else {
      const candidates = [
        path.join(root, '_ocr_winrt.py'),
        path.join(root, 'scripts', '_ocr_winrt.py'),
        path.join(root, 'tools', '_ocr_winrt.py'),
        path.join(path.dirname(absImage), '_ocr_winrt.py'),
        path.join(path.dirname(absImage), 'scripts', '_ocr_winrt.py')
      ];
      script = candidates.find(p => fs.existsSync(p)) || null;
    }
    if (!script || !fs.existsSync(script)) {
      return 'Ошибка OCR: Tesseract недоступен' + (tessError ? ' (' + tessError + ')' : '') +
        ', и WinRT-скрипт _ocr_winrt.py не найден. Укажи script_path явно.';
    }

    // --- подбор интерпретатора ---
    let python = args.python_path;
    if (!python) {
      const rt = require(path.join(__dirname, '..', 'src', 'runtime-tools'));
      const pyCandidates = [
        ...rt.pythonCommands(),
        path.join(process.env.LOCALAPPDATA || '', 'Python', 'bin', 'python.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python311', 'python.exe'),
      ];
      python = pyCandidates.find(p => {
        if (!p) return false;
        if (!path.isAbsolute(p)) return true; // полагается на PATH
        return fs.existsSync(p);
      }) || 'python';
    }

    const pyArgs = [script, absImage];
    if (args.lang) pyArgs.push('--lang', String(args.lang));

    return await new Promise(resolve => {
      execFile(python, pyArgs, { cwd: root, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        const out = (stdout || '').trim();
        const errText = (stderr || '').trim();
        if (err) {
          const detail = errText || out || String(err.message || err);
          resolve('OCR завершился с ошибкой (python=' + python + ', script=' + script + '):\n' + detail);
          return;
        }
        if (!out) {
          resolve('OCR вернул пустой результат. Текст не распознан.' + (errText ? '\nstderr: ' + errText : ''));
          return;
        }
        resolve(out + (errText ? '\n\n[stderr]\n' + errText : ''));
      });
    });
  }
};
