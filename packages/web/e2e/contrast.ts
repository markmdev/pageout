import type { Page } from "@playwright/test";

export async function lowContrastText(page: Page, minimum = 4.5): Promise<string[]> {
  return page.evaluate((floor) => {
    type Colour = [number, number, number, number];
    const parse = (value: string): Colour => {
      const srgb = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)$/.exec(value);
      if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
      const rgb = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(value);
      if (!rgb) throw new Error(`unreadable colour: ${value}`);
      return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4])];
    };
    const over = (top: Colour, under: Colour): Colour => [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as Colour;
    const luminance = (colour: Colour): number => {
      const [r, g, b] = colour.slice(0, 3).map((channel) => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const backdrop = (element: Element): Colour => {
      const layers: Colour[] = [];
      for (let at: Element | null = element; at; at = at.parentElement) {
        const fill = parse(getComputedStyle(at).backgroundColor);
        if (fill[3] > 0) layers.push(fill);
        if (fill[3] === 1) break;
      }
      const page: Colour = [255, 255, 255, 1];
      return layers.reduceRight((under, layer) => over(layer, under), page);
    };
    const opacity = (element: Element): number => {
      let total = 1;
      for (let at: Element | null = element; at; at = at.parentElement) total *= Number(getComputedStyle(at).opacity);
      return total;
    };

    const failures = new Set<string>();
    const elements = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    for (let element = elements.nextNode() as Element | null; element; element = elements.nextNode() as Element | null) {
      const text = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent!.trim()).join(" ").trim();
      if (!text || element.closest("[aria-hidden='true'], button:disabled, script, style")) continue;
      if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const style = getComputedStyle(element);
      const ink = parse(element instanceof SVGElement ? style.fill : style.color);
      const behind = backdrop(element);
      const shown = over([ink[0], ink[1], ink[2], ink[3] * opacity(element)], behind);
      const [lighter, darker] = [luminance(shown), luminance(behind)].sort((a, b) => b - a);
      const ratio = (lighter! + 0.05) / (darker! + 0.05);
      if (ratio < floor) failures.add(`${ratio.toFixed(2)}:1 “${text.slice(0, 48)}” <${element.tagName.toLowerCase()} class="${element.getAttribute("class") ?? ""}">`);
    }
    return [...failures];
  }, minimum);
}
