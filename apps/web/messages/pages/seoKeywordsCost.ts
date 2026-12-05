import { namespace } from "./define";

// Agency money text for keyword research (/seo/keywords): the price line and charged amounts.
// Deliberately in no message set (messages/client.ts): a client viewer must not receive these strings.
// Staff get them from SeoStaffMessages (components/seo). Hindi and Spanish are MACHINE DRAFTS.
export default namespace({
  en: {
    price: {
      label: "Search price",
      line: "This search costs about {price} from your credit (balance {balance}).",
      lineNoBalance: "This search costs about {price}.",
      cached: "Free: you ran this search on {date}.",
      running: "This search is already running. It costs nothing more.",
      sample: "Free in sample mode. A live search would cost about {price}.",
      byo: "Billed by DataForSEO to your own account, up to {price}. OpenGMB charges nothing.",
      exceed: "This is more than your remaining monthly budget.",
      checking: "Checking the price...",
      retry: "Try again",
    },
    errors: {
      credit: "There is not enough credit for this search. Add credit and try again.",
      budget: "This search would go over your monthly spending limit for paid lookups. An owner can raise the limit, or you can try again next month.",
      platform: "Keyword research is paused for today across the whole service. It resumes at 00:00 UTC.",
      forbidden: "You do not have permission to run keyword research here.",
    },
    action: {
      line: "This costs about {price} from your credit (balance {balance}).",
      lineNoBalance: "This costs about {price}.",
      cached: "Free: you already did this on {date}.",
      running: "This is already running. It costs nothing more.",
      sample: "Free in sample mode. The live price is about {price}.",
      byo: "Billed by DataForSEO to your own account, up to {price}. OpenGMB charges nothing.",
      low: "This costs {price} and your credit is {balance}. Top up in Billing.",
      exceed: "This is more than your remaining monthly budget.",
    },
    track: {
      price: "Checked daily on Google, about {price} per check.",
      byo: "Checked daily on Google. Paid by your own DataForSEO key.",
    },
    sites: {
      cached: "Free now: stored result from {date}.",
      noData: "Google data has no rankings for this domain in {country}. This check cost {price}.",
      failed: "The check failed. You were not charged.",
    },
    planner: {
      cached: "Free now: stored result from {date}.",
      noData: "Google has no search volume for these phrases in {country}. This check cost {price}.",
      failed: "The check failed. You were not charged.",
    },
    history: { charged: "Charged {price}" },
  },
  hi: {
    price: {
      label: "खोज की कीमत",
      line: "इस खोज में आपके क्रेडिट से लगभग {price} लगेंगे (बैलेंस {balance})।",
      lineNoBalance: "इस खोज में लगभग {price} लगेंगे।",
      cached: "मुफ़्त: आपने यह खोज {date} को चलाई थी।",
      running: "यह खोज पहले से चल रही है। इसकी और कोई लागत नहीं है।",
      sample: "नमूना मोड में मुफ़्त। असली खोज की लागत लगभग {price} होगी।",
      byo: "DataForSEO आपके अपने खाते से {price} तक बिल करता है। OpenGMB कुछ चार्ज नहीं करता।",
      exceed: "यह आपके बचे हुए मासिक बजट से ज़्यादा है।",
      checking: "कीमत देखी जा रही है...",
      retry: "फिर कोशिश करें",
    },
    errors: {
      credit: "इस खोज के लिए क्रेडिट काफ़ी नहीं है। क्रेडिट जोड़ें और फिर कोशिश करें।",
      budget: "यह खोज पेड लुकअप की आपकी मासिक खर्च सीमा से ऊपर चली जाएगी। मालिक सीमा बढ़ा सकता है, या अगले महीने फिर कोशिश करें।",
      platform: "आज पूरी सेवा में कीवर्ड रिसर्च रुकी हुई है। यह 00:00 UTC पर फिर शुरू होगी।",
      forbidden: "यहाँ कीवर्ड रिसर्च चलाने की आपको अनुमति नहीं है।",
    },
    action: {
      line: "इसमें आपके क्रेडिट से लगभग {price} लगेंगे (बैलेंस {balance})।",
      lineNoBalance: "इसमें लगभग {price} लगेंगे।",
      cached: "मुफ़्त: आपने यह {date} को पहले ही किया था।",
      running: "यह पहले से चल रहा है। इसकी और कोई लागत नहीं है।",
      sample: "नमूना मोड में मुफ़्त। असली कीमत लगभग {price} है।",
      byo: "DataForSEO आपके अपने खाते से {price} तक बिल करता है। OpenGMB कुछ चार्ज नहीं करता।",
      low: "इसकी कीमत {price} है और आपका क्रेडिट {balance} है। बिलिंग में टॉप अप करें।",
      exceed: "यह आपके बचे हुए मासिक बजट से ज़्यादा है।",
    },
    track: {
      price: "Google पर रोज़ जाँच, लगभग {price} प्रति जाँच।",
      byo: "Google पर रोज़ जाँच। भुगतान आपकी अपनी DataForSEO कुंजी से।",
    },
    sites: {
      cached: "अभी मुफ़्त: {date} का सहेजा नतीजा।",
      noData: "Google डेटा में {country} में इस डोमेन की कोई रैंकिंग नहीं है। इस जाँच की लागत {price} रही।",
      failed: "जाँच पूरी नहीं हुई। आपसे कुछ चार्ज नहीं हुआ।",
    },
    planner: {
      cached: "अभी मुफ्त: {date} का सहेजा हुआ नतीजा।",
      noData: "{country} में इन वाक्यांशों के लिए Google के पास खोज संख्या नहीं है। इस जांच में {price} लगे।",
      failed: "जांच पूरी नहीं हुई। आपसे कुछ चार्ज नहीं हुआ।",
    },
    history: { charged: "{price} चार्ज हुआ" },
  },
  es: {
    price: {
      label: "Precio de la búsqueda",
      line: "Esta búsqueda cuesta unos {price} de tu crédito (saldo {balance}).",
      lineNoBalance: "Esta búsqueda cuesta unos {price}.",
      cached: "Gratis: hiciste esta búsqueda el {date}.",
      running: "Esta búsqueda ya está en marcha. No cuesta nada más.",
      sample: "Gratis en modo de muestra. Una búsqueda real costaría unos {price}.",
      byo: "DataForSEO factura a tu propia cuenta hasta {price}. OpenGMB no cobra nada.",
      exceed: "Es más de lo que queda de tu presupuesto mensual.",
      checking: "Comprobando el precio...",
      retry: "Reintentar",
    },
    errors: {
      credit: "No hay crédito suficiente para esta búsqueda. Añade crédito e inténtalo de nuevo.",
      budget: "Esta búsqueda superaría tu límite mensual de gasto en consultas de pago. Un propietario puede subir el límite, o puedes intentarlo el mes que viene.",
      platform: "La investigación de palabras clave está en pausa hoy en todo el servicio. Se reanuda a las 00:00 UTC.",
      forbidden: "No tienes permiso para hacer investigación de palabras clave aquí.",
    },
    action: {
      line: "Esto cuesta unos {price} de tu crédito (saldo {balance}).",
      lineNoBalance: "Esto cuesta unos {price}.",
      cached: "Gratis: ya lo hiciste el {date}.",
      running: "Ya está en marcha. No cuesta nada más.",
      sample: "Gratis en modo de muestra. El precio real es de unos {price}.",
      byo: "DataForSEO factura a tu propia cuenta hasta {price}. OpenGMB no cobra nada.",
      low: "Esto cuesta {price} y tu crédito es {balance}. Recarga en Facturación.",
      exceed: "Es más de lo que queda de tu presupuesto mensual.",
    },
    track: {
      price: "Se consulta a diario en Google, unos {price} por consulta.",
      byo: "Se consulta a diario en Google. Lo paga tu propia clave de DataForSEO.",
    },
    sites: {
      cached: "Gratis ahora: resultado guardado del {date}.",
      noData: "Los datos de Google no tienen posiciones para este dominio en {country}. Esta revisión costó {price}.",
      failed: "La revisión no terminó. No se te cobró nada.",
    },
    planner: {
      cached: "Gratis ahora: resultado guardado del {date}.",
      noData: "Google no tiene volumen de búsqueda para estas frases en {country}. Esta comprobación costó {price}.",
      failed: "La comprobación no terminó. No se te cobró nada.",
    },
    history: { charged: "Se cobraron {price}" },
  },
});
