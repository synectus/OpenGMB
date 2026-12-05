// What a person reads when the AI itself failed to give a clean draft (core ai/clean-output.ts AI_BLOCKS, keyed by
// aiBlockKey in lib/labels.ts; apps/web/lib/labels.test.ts keeps the English equal to core). One source for common.aiBlock and reviewsTools bulk.aiBlock. Hindi and Spanish are MACHINE DRAFTS.
export const aiBlockText = {
  en: {
    notes: "The AI wrote notes instead of a clean text, so nothing was saved. Try again.",
    outOfRoom: "The AI ran out of room, so nothing was saved. Try again.",
    declined: "The AI declined to write this; write it yourself or try again",
    stopped: "The AI stopped before it finished, so nothing was saved. Try again.",
    monthlyLimit: "The monthly AI limit is reached, so the AI could not finish. Try again later.",
    credit: "There is not enough AI credit left, so the AI could not finish. Add credit on the Billing page.",
  },
  hi: {
    notes: "AI ने साफ़ पाठ की जगह नोट्स लिख दिए, इसलिए कुछ सहेजा नहीं गया। दोबारा कोशिश करें।",
    outOfRoom: "AI के पास जगह कम पड़ गई, इसलिए कुछ सहेजा नहीं गया। दोबारा कोशिश करें।",
    declined: "AI ने यह पाठ लिखने से मना कर दिया। ख़ुद लिखें या दोबारा कोशिश करें।",
    stopped: "AI पूरा करने से पहले रुक गया, इसलिए कुछ सहेजा नहीं गया। दोबारा कोशिश करें।",
    monthlyLimit: "मासिक AI सीमा पूरी हो गई, इसलिए AI पूरा नहीं कर सका। बाद में कोशिश करें।",
    credit: "AI के लिए पर्याप्त क्रेडिट नहीं बचा, इसलिए AI पूरा नहीं कर सका। बिलिंग पेज पर क्रेडिट जोड़ें।",
  },
  es: {
    notes: "La IA escribió notas en lugar de un texto limpio, así que no se guardó nada. Inténtalo de nuevo.",
    outOfRoom: "A la IA se le acabó el espacio, así que no se guardó nada. Inténtalo de nuevo.",
    declined: "La IA se negó a escribir este texto. Escríbelo tú mismo o inténtalo de nuevo.",
    stopped: "La IA se detuvo antes de terminar, así que no se guardó nada. Inténtalo de nuevo.",
    monthlyLimit: "Se alcanzó el límite mensual de IA, así que la IA no pudo terminar. Inténtalo más tarde.",
    credit: "No queda crédito de IA suficiente, así que la IA no pudo terminar. Añade crédito en la página de Facturación.",
  },
};
