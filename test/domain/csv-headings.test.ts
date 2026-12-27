import { expect, it } from "vitest";
import {
  parseCsv,
  parseJudgemeCsv,
  parseOkendoCsv,
  parseTrustpilotCsv,
  parseYotpoCsv,
} from "../../src/domain/import-key.ts";
import { streamCsvRecords } from "../../src/domain/streaming-import.ts";

const header = [
  "ID de la reseña",
  "ID del producto",
  "Puntuación de la reseña",
  "Contenido de la reseña",
  "Estado de la reseña",
  "Fecha de la reseña",
  "Título de la reseña",
  "ID de la variante",
  "Nombre del autor",
  "Correo del autor",
  "Respuesta del comercio",
  "Respuesta pública",
  "Fecha de la respuesta",
  "URL de imágenes",
  "Reseña incentivada",
].join(",");
const pairs = [
  {
    vendor: "Yotpo",
    parse: parseYotpoCsv,
    native:
      "Review ID,Product ID,Review Score,Review Content,Review Status,Review Creation Date,Review Title,Variant ID,Reviewer Display Name,Reviewer Email,Comment Content,Comment Public,Comment Date,Published Image URL,Incentivized",
  },
  {
    vendor: "Judge.me",
    parse: parseJudgemeCsv,
    native:
      "id,product_id,rating,body,status,review_date,title,variant_id,reviewer_name,reviewer_email,reply,reply_is_public,reply_date,picture_urls,incentivized",
  },
  {
    vendor: "Okendo",
    parse: parseOkendoCsv,
    native:
      "reviewId,productId,rating,body,status,dateCreated,title,variant_id,name,email,reply,replyIsPublic,replyDateCreated,imageUrls,incentivized",
  },
] as const;

it.each(pairs)(
  "keeps structured $vendor disclosures separate from free text",
  ({ parse, native }) => {
    const data = [
      "a,42,5,Hola,published,2026-01-02,,,,,,,,,no,EMPLOYEE,Free_Product",
      "b,42,1,Mal,published,2026-01-03,,,,,,,,,no,unsure,trial",
      "c,42,4,Bien,published,2026-01-04,,,,,,,,,no,none,none",
    ].join("\n");
    for (const headings of [
      native + ",affiliation,incentive_kind",
      header + ",Afiliación,Tipo de incentivo",
    ]) {
      const rows = parse(headings + "\n" + data);
      expect(rows).toMatchObject([
        { sourceStatus: "hidden", affiliation: "employee", incentiveKind: "free_product" },
        { sourceStatus: "hidden" },
        { sourceStatus: "published" },
      ]);
      for (const row of rows.slice(1)) {
        expect(row).not.toHaveProperty("affiliation");
        expect(row).not.toHaveProperty("incentiveKind");
      }
    }
    expect(() => parse(header + ",affiliation,Afiliación\n" + data)).toThrow("invalid_content");
  },
);

it.each(pairs)("preserves the primary review language for $vendor CSV", ({ parse, native }) => {
  const data = "a,42,1,Hola,published,2026-01-02,,,,,,,,,,pt_BR";
  for (const headings of [native + ",language", header + ",Idioma de la reseña"]) {
    expect(parse(headings + "\n" + data)).toMatchObject([{ sourceId: "a", language: "pt" }]);
  }
  const mixed = data.replace("pt_BR", "en-A,ja");
  expect(parse(native + ",language,locale\n" + mixed)).toMatchObject([{ language: "ja" }]);
  expect(() => parse(header + ",language,Idioma de la reseña\n" + data + ",es")).toThrow();
});

it.each(pairs)(
  "reads Spanish headings like the native $vendor fields without translating values",
  ({ parse, native }) => {
    const data = [
      'a,42,1,"No,\nno",published,2026-01-02,Mal,8,Ali,a@example.org,Gracias,true,2026-01-03,https://example.org/a.jpg,no',
      "b,42,5,Bien,publicada,2026-01-03,,,,,Privado,sí,,,",
      "c,42,2,,published,2026-01-04,,,,,,,,,sí",
      "d,42,4,Hola,,2026-01-05,,,,,,,,,",
    ].join("\r\n");
    const rows = parse("\ufeff" + header.toUpperCase().normalize("NFD") + "\r\n" + data);
    expect(rows).toEqual(parse(native + "\r\n" + data));
    expect(rows).toMatchObject([
      {
        sourceId: "a",
        body: "No,\nno",
        sourceStatus: "published",
        replyIsPublic: true,
        variantId: "8",
      },
      { sourceStatus: "hidden", visibilityUnconfirmed: true, replyIsPublic: false },
      { ratingOnly: true, sourceStatus: "hidden" },
      { sourceStatus: "hidden", visibilityUnconfirmed: true },
    ]);
  },
);

it.each(pairs)(
  "refuses duplicate or unsupported headings before reading a $vendor row",
  ({ parse, native }) => {
    for (const extra of [
      native.split(",")[0],
      "Estado de la reseña",
      "Estado de revisión",
      "Notas internas",
      "archway_private_tags_json",
    ]) {
      expect(() => parse(header + "," + extra)).toThrow("invalid_content");
    }
    expect(() => parse(header + "\na,42,1,One,published")).toThrow("invalid_content");
  },
);

it("accepts the Judge.me store annotation on a Spanish copy without granting visibility", () => {
  const columns =
    "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Estado de la reseña,Fecha de la reseña,review_type";
  const data = [
    columns,
    "a,,5,,,2026-01-01,STORE_REVIEW",
    "b,,1,Reservada,hidden,2026-01-02,store_review",
    "c,42,4,Bien,published,2026-01-03,store_review",
    "d,,2,Duda,published,2026-01-04,unrecognized",
    "e,,3,Falta,published,2026-01-05,product_review",
    "f,42,3,Producto,published,2026-01-06,product_review",
  ].join("\n");
  const rows = parseJudgemeCsv(data);
  expect(rows).toMatchObject([
    { subjectKind: "store", ratingOnly: true, sourceStatus: "hidden", visibilityUnconfirmed: true },
    { subjectKind: "store", sourceStatus: "hidden" },
    { productConflict: true },
    { productConflict: true },
    { productConflict: true },
    { subjectKind: "product", productId: "42", sourceStatus: "published" },
  ]);
  expect(rows[5]).not.toHaveProperty("productConflict");
  expect(() => parseOkendoCsv(data)).toThrow("csv_unsupported_column");
  expect(() => parseYotpoCsv(data)).toThrow("csv_unsupported_column");
});

it("treats store sentinels as vendor specific and rejects additional product aliases", () => {
  const yotpo = parseYotpoCsv(
    [
      "Review ID,Review Score,Review Content,Product ID,Product Handle,Review Type",
      "a,1,Late,YOTPO_SITE_REVIEWS,,site_review",
      "b,5,Fast,yotpo_site_reviews,cup,",
    ].join("\n"),
  );
  expect(yotpo[0]).toMatchObject({ subjectKind: "store", productId: null });
  expect(yotpo[0]).not.toHaveProperty("productConflict");
  expect(yotpo[1]).toMatchObject({ productConflict: true });
  for (const column of ["product_id", "productHandle", "productSku", "product_sku"]) {
    const row = parseOkendoCsv(`reviewId,rating,body,handle,${column}\nx,3,Fine,SITE_REVIEW,42`)[0];
    expect(row).toMatchObject({ productConflict: true });
  }
  expect(
    parseJudgemeCsv("id,rating,body,product_id\nx,3,Fine,yotpo_site_reviews")[0],
  ).toMatchObject({
    subjectKind: "product",
    productId: "yotpo_site_reviews",
  });
});

it("keeps ambiguous Yotpo visibility private even with an affirmative Published flag", () => {
  expect(
    parseYotpoCsv(
      "Review ID,Review Score,Review Content,Estado de la reseña,Published\na,1,Late,oculta,true",
    ),
  ).toMatchObject([{ sourceStatus: "hidden", visibilityUnconfirmed: true }]);
});

it("splits UTF-8 accents across chunks and only accepts Publicada in a Yotpo file", async () => {
  const text = "Puntuación de la reseña,Contenido de la reseña,Publicada\n5,Sí,false";
  const bytes = new TextEncoder().encode(text);
  const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte));
  const rows = [];
  for await (const row of streamCsvRecords(chunks, { source: "import_yotpo" })) {
    rows.push(row);
  }
  expect(rows).toMatchObject([
    {
      headers: ["puntuación_de_la_reseña", "contenido_de_la_reseña", "publicada"],
      record: { review_score: "5", review_content: "Sí", published: "false" },
    },
  ]);
  expect(parseYotpoCsv(text)).toMatchObject([{ sourceStatus: "hidden" }]);
  expect(() => parseJudgemeCsv(text)).toThrow("csv_unsupported_column");
  expect(() => parseOkendoCsv(text)).toThrow("csv_unsupported_column");
});

it.each(pairs)("does not repair malformed quotes into a public $vendor status", ({ parse }) => {
  const columns = "Puntuación de la reseña,Contenido de la reseña,Estado de la reseña";
  for (const value of ['"published', 'pub"lish"ed', '"pub"lished']) {
    expect(() => parse(columns + "\n4,Hola," + value)).toThrow("csv_invalid_quotes");
  }
});

it("does not translate generic CSV, other vendors or ambiguous English field names", () => {
  const csv = header + "\na,42,5,Great,published,2026-01-01,,,,,,,,,";
  expect(parseCsv(csv)[0]).toHaveProperty("id_de_la_reseña", "a");
  expect(parseTrustpilotCsv(csv)).toEqual([]);
  expect(
    parseOkendoCsv("review_id,review_score,review_content,status\na,4,Fine,published"),
  ).toEqual([]);
});
