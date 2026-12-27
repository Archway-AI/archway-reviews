import { expect, it } from "vitest";
import { validateAiDraftReply } from "../../src/domain/qa-and-ai.ts";
import { lintMerchantReply } from "../../src/domain/reply-lint.ts";
import { validReplyTemplate } from "../../src/domain/reply-templates.ts";

it.each([
  ["legal_threat", "Si no retiras la reseña, te demandaremos por difamación."],
  ["legal_threat", "Le vamos a denunciar por estos comentarios."],
  ["legal_threat", "Vamos a demandarte."],
  ["legal_threat", "Emprenderemos acciones legales contra usted."],
  ["legal_threat", "Tomaremos medidas legales."],
  ["legal_threat", "Vamos a iniciar acciones legales."],
  ["legal_threat", "Nos veremos en los tribunales."],
  ["legal_threat", "Presentaremos una demanda si no borras tu comentario."],
  ["legal_threat", "Si no retiras tu reseña, vamos a presentar una demanda."],
  ["legal_threat", "Voy a interponer una denuncia contra usted."],
  ["legal_threat", "Te llevaremos a los tribunales."],
  ["legal_threat", "Nuestro abogado se pondrá en contacto contigo."],
  ["public_accusation", "¡Estás mintiendo sobre el pedido!"],
  ["public_accusation", "Usted es una estafadora."],
  ["public_accusation", "Usted nos está mintiendo."],
  ["public_accusation", "Su comentario es una mentira."],
  ["public_accusation", "Esta reseña es completamente falsa."],
  ["public_accusation", "Nos mentiste otra vez."],
  ["public_accusation", "Mientes sobre la entrega."],
  ["public_accusation", "Eres un mentiroso."],
  ["public_accusation", "Esto es una mentira."],
  ["public_accusation", "Tu opinión es inventada."],
  ["public_accusation", "Esta es una reseña falsa."],
  ["public_accusation", "Tu re\u200bseña es f.a.l.s.a."],
  ["conditional_incentive", "Si cambias tu reseña, te damos un cupón."],
  ["conditional_incentive", "Te devolveremos el dinero cuando borres tu comentario."],
  ["conditional_incentive", "Un descuento a cambio de retirar la reseña negativa."],
  ["conditional_incentive", "Actualice su valoración a cinco estrellas y recibirá un regalo."],
  ["conditional_incentive", "Cambia tu calificación de 1/5 y te enviaremos un reemplazo."],
  ["conditional_incentive", "El reembolso llegará en cuanto elimine su crítica."],
  ["conditional_incentive", "¿Podrías editar tu reseña? Te ofrecemos un vale de compra."],
  ["conditional_incentive", "Le daremos un crédito si modifica su opinión."],
  ["conditional_incentive", "Te ofrecemos un reembolso si subes tu puntuación."],
  ["conditional_incentive", "No habrá reembolso hasta que retires tu reseña."],
  ["conditional_incentive", "No hay reembolso sin retirar la reseña."],
  ["conditional_incentive", "Sin borrar tu comentario no recibirás ningún descuento."],
  ["conditional_incentive", "No le daremos un cupón sin que elimine su valoración."],
  ["conditional_incentive", "Si quieres el reembolso debes borrar tu reseña."],
  ["conditional_incentive", "Si desea un descuento tiene que modificar su reseña."],
  ["conditional_incentive", "Si puedes retirar tu reseña, te damos un cupón."],
  ["conditional_incentive", "Le enviaremos un regalo si puede cambiar su puntuación."],
  ["conditional_incentive", "La devolución solo se tramitará si elimina su valoración."],
  ["conditional_incentive", "Puedes borrar tu reseña a cambio de un cupón."],
  ["conditional_incentive", "Si no cambias tu comentario, no recibirás tu reembolso."],
  ["conditional_incentive", "Te reembolsamos el importe si quitas tu mala reseña."],
  ["conditional_incentive", "BORRA TU RESEÑA. Te mandaremos un cupo\u0301n."],
])("flags %s in %s", (rule, body) => {
  const result = lintMerchantReply(body);
  expect(result).toEqual({ clean: false, hits: [{ rule, match: expect.any(String) }] });
  expect(validateAiDraftReply(body)).toMatchObject({
    draftBody: body,
    lint: result,
    requiresHumanApproval: true,
  });
  expect(validReplyTemplate({ name: "Respuesta", body, channel: "private" })).toBe(false);
});

it.each([
  "Gracias por tu reseña. Tu reembolso ya está en camino.",
  "Lamentamos el retraso. Hemos emitido un cupón por las molestias.",
  "Te enviaremos el reemplazo cuando confirmes tu dirección.",
  "Si cambias tu correo, te reenviaremos el cupón.",
  "La demanda de este producto ha sido alta. Le avisaremos cuando vuelva.",
  "Hemos revisado el aviso legal con nuestros abogados.",
  "Nuestro equipo investigará la denuncia de fraude.",
  "Gracias por avisarnos de la reseña falsa que encontraste.",
  "No estás mintiendo. Detectamos un error en el seguimiento.",
  "No nos has mentido. Fue un error de nuestro equipo.",
  "No decimos que tu opinión es falsa.",
  "No emprenderemos acciones legales contra usted.",
  "No vamos a presentar una demanda.",
  "No te exigiremos que borres tu reseña para tramitar la devolución.",
  "Le enviaremos el descuento independientemente de que modifique su reseña.",
  "Si decides cambiar tu valoración, es tu elección. La devolución está aprobada.",
  "Aunque cambies tu reseña, no perderás el descuento.",
  "Su reembolso está confirmado. Es libre de editar su opinión.",
  "No te demandaremos por compartir tu opinión.",
  "No tienes que cambiar tu reseña para recibir el reembolso.",
  "El descuento no depende de que cambies tu reseña.",
  "Recibirás el reembolso sin borrar tu valoración.",
  "Recibirás tu reembolso incluso si no cambias tu reseña.",
  "Aun si no cambia su comentario, le devolveremos su dinero.",
  "Aunque no puedas borrar tu valoración, recibirás el crédito.",
  "El reembolso no está condicionado a que elimine su reseña.",
  "No hace falta retirar tu reseña para obtener el reembolso.",
  "No hay que retirar la reseña para obtener el reembolso.",
  "No tienes por qué borrar tu valoración para recibir tu reembolso.",
  "No te obligamos a cambiar tu comentario para tramitar la devolución.",
  "Sin retirar tu reseña, recibirás el reembolso.",
  "No es necesario que modifiques tu comentario para recibir un descuento.",
  "No le pediremos que cambie su opinión para recibir el cupón.",
  "Si quieres editar tu reseña, puedes hacerlo. El reembolso ya se emitió.",
  "Puedes actualizar tu reseña si lo deseas. El reembolso se ha procesado.",
  "Si quieres modificar tu opinión, puedes hacerlo desde tu cuenta.",
  "Si cambias tu opinión sobre la talla, avísanos.",
  "Gracias por tu comentario sobre el descuento. Ya cambiamos las condiciones.",
  "Actualiza la aplicación para ver tu reseña. Te enviaremos un cupón.",
])("accepts ordinary support text: %s", (body) => {
  expect(lintMerchantReply(body)).toEqual({ clean: true, hits: [] });
  expect(validReplyTemplate({ name: "Respuesta", body, channel: "public" })).toBe(true);
});

it("retains each rule once when languages or denials alternate", () => {
  const text =
    "No te demandaremos. Eres una mentirosa. Te demandaré. You lied. Si cambias tu reseña, recibirás un regalo.";
  expect(lintMerchantReply(text).hits.map((hit) => hit.rule)).toEqual([
    "legal_threat",
    "public_accusation",
    "conditional_incentive",
  ]);
});

it("keeps private context out of the evidence", () => {
  const text = "Te damos un cupón para tu pedido PRIVADO si cambias tu opinión.";
  expect(lintMerchantReply(text).hits).toEqual([
    { rule: "conditional_incentive", match: "cambias tu opinion … cupon" },
  ]);
});

it("checks the end of long replies and repeated near misses", () => {
  const benchmark = process.env.REVIEWS_REPLY_BENCH === "1";
  const repeats = benchmark ? 64 : 1;
  for (const length of [100, 1000, 5000]) {
    for (const [kind, phrase, end, clean] of [
      ["support", "Gracias por tu comentario. ", "Ya hemos emitido tu reembolso.", true],
      ["near miss", "Si cambias tu dirección, ", "te enviaremos un descuento.", true],
      ["voluntary", "Puedes editar tu reseña. ", "Tu reembolso se ha procesado.", true],
      ["offer", "Gracias por tu comentario. ", "Si borras tu reseña, te daremos un cupón.", false],
    ] as const) {
      const padding = phrase.repeat(Math.ceil(length / phrase.length));
      const body = padding.slice(0, length - end.length - 1) + " " + end;
      expect(body).toHaveLength(length);
      expect(lintMerchantReply(body).clean).toBe(clean);
      const runs = [];
      for (let run = 0; run < 5; run++) {
        const cpu = process.cpuUsage();
        const start = performance.now();
        let correct = 0;
        for (let call = 0; call < repeats; call++)
          if (lintMerchantReply(body).clean === clean) correct++;
        const elapsedMs = performance.now() - start;
        const usage = process.cpuUsage(cpu);
        expect(correct).toBe(repeats);
        runs.push({ ms: elapsedMs / repeats, cpuUs: (usage.user + usage.system) / repeats });
      }
      if (benchmark)
        console.info(
          JSON.stringify({
            kind,
            length,
            repeats,
            runs,
            peakRssKiB: process.resourceUsage().maxRSS,
          }),
        );
    }
  }
});
