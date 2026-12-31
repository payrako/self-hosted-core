import PDFDocument from "pdfkit";
import { itemized } from "./itemized-pdf";
import type { Info } from "../application/ports";
const regular =
  require.resolve("@fontsource/urbanist/files/urbanist-latin-400-normal.woff");
const bold =
  require.resolve("@fontsource/urbanist/files/urbanist-latin-700-normal.woff");
const ink = "#122D29",
  muted = "#496660",
  mint = "#DCF8D4";
export async function renderInvoice({
  invoice: i,
  seller,
  customer,
  note,
}: Info) {
  const document = note ?? i;
  const issued = new Date(document.issuedAt);
  const doc = new PDFDocument({
    size: "A4",
    bufferPages: !!(i.breakdown || note),
    margin: 0,
    info: {
      Title: document.number,
      Author: seller.company,
      CreationDate: issued,
      ModDate: issued,
    },
  });
  const chunks: Buffer[] = [];
  const result = new Promise<string>((resolve, reject) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.once("error", reject);
    doc.once("end", () => resolve(Buffer.concat(chunks).toString("base64")));
  });
  const fr = seller.locale === "fr",
    t = (a: string, b: string) => (fr ? a : b);
  const date = (value: string) =>
    new Date(value).toLocaleDateString(fr ? "fr-FR" : "en-GB", {
      timeZone: "UTC",
      dateStyle: "medium",
    });
  const amount = (n: number) =>
    new Intl.NumberFormat(fr ? "fr-FR" : "en-GB", {
      style: "currency",
      currency: i.currency,
      currencyDisplay: "code",
    })
      .format(n / (i.currency === "XOF" ? 1 : 100))
      .replace(/[\u202f\u00a0]/g, " ");
  const text = (
    value: string,
    x: number,
    y: number,
    width: number,
    size = 11,
    heavy = false,
    color = ink,
    right = false,
    height?: number,
  ) => {
    if (height) {
      doc.font(heavy ? bold : regular);
      while (
        size > 7.5 &&
        doc.fontSize(size).heightOfString(value, { width, lineGap: 2 }) > height
      )
        size -= 0.5;
    }
    doc
      .font(heavy ? bold : regular)
      .fontSize(size)
      .fillColor(color)
      .text(value, x, y, {
        width,
        lineGap: 2,
        align: right ? "right" : "left",
      });
  };
  const rule = (y: number) =>
    doc.moveTo(42, y).lineTo(553, y).lineWidth(0.6).stroke("#D9E3E0");
  // Payrako UI 0.8 Mark. Keep the server renderer independent of React.
  doc
    .save()
    .translate(42, 43)
    .scale(26 / 40);
  doc.roundedRect(0, 0, 40, 40, 10).fill("#9BE66D");
  doc
    .lineCap("round")
    .lineJoin("round")
    .lineWidth(2.1)
    .path(
      "M8 14h5l5-5h7a8 8 0 1 1 0 16h-4l-6 6 M8 20h7l5-5h5a2 2 0 1 1 0 4h-5l-7 7H8",
    )
    .stroke(ink);
  doc.restore();
  text("Payrako", 76, 45, 130, 18, true);
  text(
    note ? t("AVOIR", "CREDIT NOTE") : t("FACTURE", "INVOICE"),
    350,
    39,
    203,
    13,
    true,
    muted,
    true,
  );
  text(document.number, 283, 58, 270, 20, true, ink, true);
  rule(99);
  function party(
    x: number,
    title: string,
    name: string,
    address: string,
    registration?: string,
  ) {
    text(title, x, 120, 238, 10, true, muted);
    text(name, x, 143, 238, 13, true, ink, false, 47);
    text(
      address,
      x,
      Math.max(doc.y + 4, 166),
      238,
      10,
      false,
      muted,
      false,
      65,
    );
    if (registration)
      text(registration, x, doc.y + 5, 238, 10, true, ink, false, 38);
  }
  party(
    42,
    t("ÉMETTEUR", "FROM"),
    seller.company,
    seller.address,
    seller.registration,
  );
  const sellerEnd = doc.y;
  party(
    311,
    t("CLIENT", "BILL TO"),
    customer.name,
    customer.address,
    customer.taxId,
  );
  if (i.breakdown || note) {
    itemized(
      {
        doc,
        text,
        t,
        date,
        amount,
        rule,
        ink,
        muted,
        mint,
        regular,
        bold,
        start: Math.max(sellerEnd, doc.y) + 24,
      },
      i,
      note,
    );
    doc.end();
    return result;
  }
  rule(314);
  text(
    t("Émise le", "Issued") + "   " + date(i.issuedAt),
    42,
    332,
    250,
    11,
    true,
  );
  text(
    t("Échéance", "Due") + "   " + date(i.dueAt),
    303,
    332,
    250,
    11,
    true,
    ink,
    true,
  );
  text(
    t("Référence", "Reference") + "    " + i.reference,
    42,
    356,
    511,
    10,
    false,
    muted,
  );
  doc.roundedRect(42, 390, 511, 32, 6).fill("#F0F5F3");
  text(t("DÉSIGNATION", "DESCRIPTION"), 54, 400, 270, 10, true, muted);
  text(t("MONTANT TTC", "GROSS AMOUNT"), 363, 400, 177, 10, true, muted, true);
  text(i.product + " / " + i.plan, 54, 437, 328, 11, true, ink, false, 60);
  text(amount(i.amount), 388, 437, 152, 11, true, ink, true);
  text(
    i.periodEnd
      ? date(i.dueAt) + "  –  " + date(i.periodEnd)
      : t("Paiement unique", "One-time payment"),
    54,
    502,
    335,
    10,
    false,
    muted,
  );
  if (i.adjustment) {
    text(
      t("Prorata du changement de tarif", "Prorated price change"),
      54,
      535,
      325,
    );
    text(
      (i.adjustment > 0 ? "+" : "") + amount(i.adjustment),
      385,
      535,
      155,
      11,
      false,
      ink,
      true,
    );
  }
  rule(570);
  text(t("Total HT", "Net amount"), 260, 592, 120);
  text(amount(i.net), 375, 592, 165, 11, false, ink, true);
  text(
    t("Taxe incluse", "Tax included") + " (" + i.taxBps / 100 + " %)",
    260,
    619,
    155,
  );
  text(amount(i.tax), 406, 619, 134, 11, false, ink, true);
  doc.roundedRect(42, 658, 511, 65, 9).fill(mint);
  text(t("Total TTC", "Total incl. tax"), 55, 681, 218, 15, true);
  text(amount(i.total), 239, 677, 301, 21, true, ink, true);
  text(
    t(
      "Règlement via le lien privé du marchand. Cette facture ne vaut pas reçu.",
      "Pay using the merchant’s private link. This invoice is not a receipt.",
    ),
    42,
    752,
    511,
    10,
    false,
    muted,
  );
  rule(785);
  text(i.number, 42, 797, 300, 9, true, muted);
  text("1   /   1", 433, 797, 120, 9, true, muted, true);
  doc.end();
  return result;
}
