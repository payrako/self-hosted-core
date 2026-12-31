import type { Invoice } from "../domain/billing";
import { invoiceLines, type CreditNote, type Line } from "../domain/fiscal";
type Canvas = {
  start: number;
  doc: PDFKit.PDFDocument;
  text: (
    value: string,
    x: number,
    y: number,
    width: number,
    size?: number,
    heavy?: boolean,
    color?: string,
    right?: boolean,
    height?: number,
  ) => void;
  t: (fr: string, en: string) => string;
  date: (v: string) => string;
  amount: (n: number) => string;
  rule: (y: number) => unknown;
  ink: string;
  muted: string;
  mint: string;
  regular: string;
  bold: string;
};
export function itemized(canvas: Canvas, i: Invoice, note?: CreditNote) {
  const { doc, text, t, date, amount, rule, ink, muted, mint, regular, bold } =
    canvas;
  const target = note ?? i;
  const original = invoiceLines(i);
  const rows = note
    ? note.lines.map((c) => ({ ...original[c.line - 1], ...c }))
    : original;
  const signed = (n: number) => amount(note && n ? -n : n);
  let y = canvas.start;
  rule(y);
  text(
    t("Émission", "Issued") + "   " + date(target.issuedAt),
    42,
    y + 13,
    220,
    10,
    true,
  );
  text(
    note
      ? t("Facture", "Invoice") +
          "   " +
          i.number +
          "   ·   " +
          date(i.issuedAt)
      : t("Échéance", "Due") + "   " + date(i.dueAt),
    258,
    y + 13,
    295,
    10,
    true,
    ink,
    true,
  );
  text(
    t("Référence", "Reference") +
      "   " +
      i.reference +
      (i.breakdown
        ? "    /    " +
          t("Pays de taxation", "Tax country") +
          "   " +
          i.breakdown.country
        : ""),
    42,
    y + 32,
    511,
    9,
    false,
    muted,
  );
  y = doc.y + 8;
  if (i.periodEnd) {
    text(
      t("Période", "Period") +
        "   " +
        date(i.dueAt) +
        " - " +
        date(i.periodEnd),
      42,
      y,
      511,
      9,
      false,
      muted,
    );
    y += 17;
  }
  if (note) {
    text(t("Motif", "Reason") + "   " + note.reason, 42, y, 511, 10, true);
    y = doc.y + 13;
  }
  function next(height: number, header?: () => void) {
    if (y + height <= 763) return;
    doc.addPage();
    text("Payrako", 42, 39, 180, 15, true);
    text(target.number, 230, 40, 323, 13, true, ink, true);
    rule(72);
    y = 87;
    header?.();
  }
  function caption(last: boolean) {
    doc.roundedRect(42, y, 511, 25, 5).fill("#F0F5F3");
    text(
      last ? t("DÉTAIL DES TAXES", "TAX BREAKDOWN") : t("DÉSIGNATION", "ITEM"),
      51,
      y + 7,
      215,
      9,
      true,
      muted,
    );
    text(t("HT", "NET"), 270, y + 7, 88, 9, true, muted, true);
    text(t("TAXE", "TAX"), 362, y + 7, 88, 9, true, muted, true);
    text(t("TTC", "GROSS"), 454, y + 7, 90, 9, true, muted, true);
    y += 25;
  }
  function amounts(row: Pick<Line, "net" | "tax" | "total">, at: number) {
    text(signed(row.net), 270, at, 88, 9.5, false, ink, true, 18);
    text(signed(row.tax), 362, at, 88, 9.5, false, ink, true, 18);
    text(signed(row.total), 454, at, 90, 9.5, true, ink, true, 18);
  }
  const groups = new Map<
    string,
    { net: number; tax: number; total: number; basis?: string }
  >();
  const height = (s: string, w: number, font: string, size: number) =>
    doc.font(font).fontSize(size).heightOfString(s, { width: w, lineGap: 2 });
  const first = () => caption(false),
    last = () => caption(true);
  first();
  for (const row of rows) {
    const name = row.line + ". " + row.description;
    const r = row.rule;
    const category =
      r?.treatment === "reverse_charge"
        ? t("Autoliquidation", "Reverse charge")
        : r?.treatment === "exempt"
          ? t("Exonéré", "Exempt")
          : (row.taxBps / 100).toLocaleString(t("fr-FR", "en-GB")) + " %";
    const label = (r ? r.label + " · " + r.category + " · " : "") + category;
    const unit = note
      ? t("Ligne d’origine ", "Original line ") + row.line
      : row.quantity +
        " × " +
        amount(row.unitAmount) +
        " " +
        (row.pricing === "exclusive" ? t("HT", "net") : t("TTC", "gross"));
    const detail = unit + "   /   " + (r ? r.category + " · " : "") + category;
    const h =
      height(name, 215, bold, 10) + height(detail, 215, regular, 9) + 19;
    next(h, first);
    text(name, 51, y + 7, 215, 10, true);
    text(detail, 51, doc.y + 1, 215, 9, false, muted);
    amounts(row, y + 9);
    y += h;
    rule(y);
    const g = groups.get(label) ?? {
      net: 0,
      tax: 0,
      total: 0,
      basis: r?.basis,
    };
    g.net += row.net;
    g.tax += row.tax;
    g.total += row.total;
    groups.set(label, g);
  }
  const taxes = [...groups].map(([label, group]) => {
    const name = label + (group.basis ? "\n" + group.basis : "");
    return { name, group, h: height(name, 213, regular, 9) + 15 };
  });
  y += 16;
  const endHeight = 115;
  next(Math.min(625, 25 + taxes.reduce((n, x) => n + x.h, 0) + endHeight));
  last();
  for (const { name, group, h } of taxes) {
    next(h + (group === taxes.at(-1)?.group ? endHeight : 0), last);
    text(name, 51, y + 7, 213, 9, false, muted);
    amounts(group, y + 7);
    y += h;
    rule(y);
  }
  next(endHeight);
  y += 10;
  text(
    t("Total HT", "Net total") +
      "   " +
      signed(target.net) +
      "     /     " +
      t("Taxes", "Tax") +
      "   " +
      signed(target.tax),
    42,
    y,
    511,
    10,
    true,
    muted,
    true,
  );
  y += 22;
  doc.roundedRect(42, y, 511, 48, 7).fill(mint);
  text(
    note
      ? t("Total de l’avoir", "Total credit")
      : t("Total TTC", "Total incl. tax"),
    54,
    y + 15,
    200,
    14,
    true,
  );
  text(signed(target.total), 238, y + 12, 302, 18, true, ink, true);
  text(
    note
      ? note.kind === "before_payment"
        ? t(
            "Cet avoir réduit le solde à régler.",
            "This credit reduces the amount due.",
          )
        : t(
            "Cet avoir ne vaut pas justificatif de remboursement.",
            "This credit note is not proof of a refund.",
          )
      : t(
          "Règlement via le lien privé du marchand. Cette facture ne vaut pas reçu.",
          "Pay using the merchant’s private link. This invoice is not a receipt.",
        ),
    42,
    y + 59,
    511,
    9,
    false,
    muted,
  );
  const { count } = doc.bufferedPageRange();
  for (let index = 0; index < count; index++) {
    doc.switchToPage(index);
    rule(785);
    text(target.number, 42, 797, 300, 9, true, muted);
    text(index + 1 + "   /   " + count, 433, 797, 120, 9, true, muted, true);
  }
}
