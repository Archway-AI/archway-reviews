import type { ImportSource } from "./csv-vendors.ts";
import { ReviewError } from "./errors.ts";

// A curated Spanish template for each vendor. Keys follow csvColumn, values
// are the exact fields read by that vendor's normalizer.
const shared = {
  id_de_la_variante: "variant_id",
  idioma_de_la_reseña: "language",
  reseña_incentivada: "incentivized",
  afiliación: "affiliation",
  tipo_de_incentivo: "incentive_kind",
};
const judgemeAndOkendo = {
  ...shared,
  puntuación_de_la_reseña: "rating",
  contenido_de_la_reseña: "body",
  título_de_la_reseña: "title",
  estado_de_la_reseña: "status",
  respuesta_del_comercio: "reply",
};
const templates = {
  import_yotpo: {
    ...shared,
    id_de_la_reseña: "review_id",
    id_del_producto: "product_id",
    puntuación_de_la_reseña: "review_score",
    contenido_de_la_reseña: "review_content",
    título_de_la_reseña: "review_title",
    estado_de_la_reseña: "review_status",
    fecha_de_la_reseña: "review_creation_date",
    nombre_del_autor: "reviewer_display_name",
    correo_del_autor: "reviewer_email",
    respuesta_del_comercio: "comment_content",
    respuesta_pública: "comment_public",
    fecha_de_la_respuesta: "comment_date",
    url_de_imágenes: "published_image_url",
    publicada: "published",
  },
  import_judgeme: {
    ...judgemeAndOkendo,
    id_de_la_reseña: "id",
    id_del_producto: "product_id",
    fecha_de_la_reseña: "review_date",
    nombre_del_autor: "reviewer_name",
    correo_del_autor: "reviewer_email",
    respuesta_pública: "reply_is_public",
    fecha_de_la_respuesta: "reply_date",
    url_de_imágenes: "picture_urls",
  },
  import_okendo: {
    ...judgemeAndOkendo,
    id_de_la_reseña: "reviewid",
    id_del_producto: "productid",
    fecha_de_la_reseña: "datecreated",
    nombre_del_autor: "name",
    correo_del_autor: "email",
    respuesta_pública: "replyispublic",
    fecha_de_la_respuesta: "replydatecreated",
    url_de_imágenes: "imageurls",
  },
};
const spanish = new Set(Object.values(templates).flatMap(Object.keys));

/** Keep the source schema for reconciliation. Resolve column names once, before reading any values. */
export function importColumns(headers: readonly string[], source?: ImportSource, strict = false) {
  const guarded =
    source === "import_yotpo" || source === "import_judgeme" || source === "import_okendo";
  const translated = guarded && headers.some((name) => spanish.has(name.normalize("NFC")));
  let columns = headers;
  if (translated) {
    const template = templates[source];
    const aliases = new Map(Object.entries(template));
    const native = new Set<string>(Object.values(template));
    native.add("reply_email_only");
    if (source === "import_judgeme") native.add("review_type");
    columns = headers.map((name) => {
      const key = aliases.get(name.normalize("NFC")) ?? name;
      // Dropping an unfamiliar field could discard a disclosure or a privacy veto.
      if (!native.has(key))
        throw new ReviewError("invalid_content", { reason: "csv_unsupported_column" });
      return key;
    });
  }
  if ((guarded || strict) && new Set(columns).size !== columns.length) {
    throw new ReviewError("invalid_content", { reason: "csv_duplicate_columns" });
  }
  return { columns, strictRows: strict || translated };
}
