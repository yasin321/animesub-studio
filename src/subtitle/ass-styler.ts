import type { SubtitleDocument } from '../types.ts';

export interface PersianAssStyleOptions {
  fontName: string;
  fontSize: number;
}

export function applyPersianAssStyling(
  doc: SubtitleDocument,
  options: PersianAssStyleOptions,
): SubtitleDocument {
  const scriptInfo: Record<string, string> = {
    ...doc.scriptInfo,
    ScriptType: 'v4.00+',
    WrapStyle: doc.scriptInfo.WrapStyle ?? '0',
    ScaledBorderAndShadow: 'yes',
  };

  if (!scriptInfo.PlayResX) scriptInfo.PlayResX = '1920';
  if (!scriptInfo.PlayResY) scriptInfo.PlayResY = '1080';

  const playResY = Number.parseInt(scriptInfo.PlayResY, 10) || 1080;
  // Scale requested 1080p font size proportionally if video script uses 720p/360p PlayResY
  const scaledSize = Math.max(16, Math.round((options.fontSize * playResY) / 1080));
  const scaledMarginV = Math.max(18, Math.round((42 * playResY) / 1080));
  const scaledOutline = ((2.6 * playResY) / 1080).toFixed(1);

  const header = doc.stylesHeader;
  const idxOf = (col: string) => header.findIndex((h) => h.toLowerCase() === col.toLowerCase());

  const styles: Record<string, string[]> = {};
  for (const [name, fields] of Object.entries(doc.styles)) {
    styles[name] = [...fields];
  }

  const updateOrCreateStyle = (styleName: string, isItalic = false) => {
    const existing = styles[styleName];
    const row = existing ? [...existing] : new Array<string>(header.length).fill('0');
    const set = (col: string, val: string) => {
      const idx = idxOf(col);
      if (idx >= 0) row[idx] = val;
    };

    set('Name', styleName);
    set('Fontname', options.fontName);
    set('Fontsize', String(scaledSize));
    if (!existing) {
      set('PrimaryColour', '&H00FFFFFF');
      set('SecondaryColour', '&H000000FF');
      set('OutlineColour', '&H00000000');
      set('BackColour', '&H80000000');
      set('Bold', '0');
      set('Underline', '0');
      set('StrikeOut', '0');
      set('ScaleX', '100');
      set('ScaleY', '100');
      set('Spacing', '0');
      set('Angle', '0');
      set('BorderStyle', '1');
      set('Outline', scaledOutline);
      set('Shadow', '1.2');
      set('Alignment', '2');
      set('MarginL', '40');
      set('MarginR', '40');
      set('MarginV', String(scaledMarginV));
    }
    set('Italic', isItalic ? '-1' : '0');
    set('Encoding', '1');
    styles[styleName] = row;
  };

  // Update main dialogue styles to use clean Persian font while preserving special sign styles
  const dialogueStyleNames = new Set<string>(['Default']);
  for (const name of Object.keys(styles)) {
    if (/^(default|main|dialogue|italics|top|narration|flashback)$/i.test(name)) {
      dialogueStyleNames.add(name);
    } else {
      // Keep sign/typeset styles intact, only ensure UTF-8 Encoding=1
      const encIdx = idxOf('Encoding');
      if (encIdx >= 0) styles[name][encIdx] = '1';
    }
  }

  for (const name of dialogueStyleNames) {
    updateOrCreateStyle(name, /italic/i.test(name));
  }

  return {
    ...doc,
    format: 'ass',
    scriptInfo,
    styles,
  };
}
