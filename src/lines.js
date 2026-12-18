// Fixed lines. Each one is turned into audio once (npm run build-lines) and then played from disk for free.
// To change wording: edit here, run build-lines again, listen to the files, restart.
export function fixedLines({ shop, call, dues }) {
  const rec = call.record ? ' यह कॉल रिकॉर्ड हो रही है।' : '';
  const lines = {
    GREETING: `नमस्ते, ${shop.spokenName} में आपका स्वागत है। मैं ऑटोमेटेड असिस्टेंट हूँ।${rec} बताइए, आपको क्या सामान चाहिए?`,
    ANYTHING_ELSE: 'और कुछ चाहिए?',
    ANYTHING_ELSE_2: 'ठीक है, और बताइए?',
    ASK_ITEM: 'बताइए, आपको कौन सा सामान चाहिए?',
    ASK_QTY: 'कितनी मात्रा चाहिए?',
    ASK_NAME: 'आपका शुभ नाम बता दीजिए?',
    ASK_PHONE: 'अपना दस अंकों का WhatsApp नंबर बता दीजिए।',
    CONFIRM: 'क्या यह लिस्ट सही है?',
    ASK_CORRECTION: 'ठीक है, बताइए क्या बदलना है?',
    REPEAT: 'माफ़ कीजिए, आवाज़ साफ़ नहीं आई। एक बार फिर बताइए?',
    NO_PRICE: 'रेट हमारा एग्जीक्यूटिव कोटेशन में भेज देगा।',
    FILLER: 'जी, एक सेकंड।',
    STILL_THERE: 'क्या आप लाइन पर हैं?',
    CLOSING: 'आपकी ऑर्डर इंक्वायरी मुझे मिल गई है। हमारा एग्जीक्यूटिव जल्द ही आपको इसकी कोटेशन भेज देगा। धन्यवाद।',
    CLOSE_NO_ORDER: 'ठीक है। कॉल करने के लिए धन्यवाद।',
    TIME_UP: 'अभी तक की लिस्ट मैंने लिख ली है। बाकी जानकारी के लिए हमारा एग्जीक्यूटिव आपसे संपर्क करेगा। धन्यवाद।',
    TRANSFER: 'एक मिनट, मैं आपकी बात हमारे स्टाफ से करवा रही हूँ।',
    CALL_BACK: 'मैंने नोट कर लिया है। हमारा स्टाफ आपको जल्द कॉल करेगा। धन्यवाद।',
    VOICEMAIL: 'कृपया अपना नाम और पूरा ऑर्डर बोल दीजिए। मैं इसे रिकॉर्ड कर रही हूँ।',
    VOICEMAIL_THANKS: 'धन्यवाद। आपका ऑर्डर रिकॉर्ड हो गया है। हमारा एग्जीक्यूटिव आपसे संपर्क करेगा।',
  };
  return dues?.calls ? { ...lines, ...dueLines(shop, rec) } : lines;
}
const dueLines = (shop, rec) => ({
  DUE_HELLO: `नमस्ते, मैं ${shop.spokenName} से ऑटोमेटेड असिस्टेंट बोल रही हूँ।${rec}`,
  DUE_WHEN: 'आप भुगतान किस तारीख तक कर पाएँगे?',
  DUE_REPEAT: 'माफ़ कीजिए, आवाज़ साफ़ नहीं आई। एक बार फिर बताइए?',
  DUE_THANKS: 'ठीक है। भुगतान की जानकारी आपको WhatsApp पर मिल जाएगी। धन्यवाद।',
  DUE_PAID: 'ठीक है, धन्यवाद। हम अपने हिसाब में जाँच लेंगे। तब तक आपको रिमाइंडर नहीं आएगा।',
  DUE_CHECK: 'मैंने लिख लिया है। हमारा स्टाफ हिसाब देखकर आपसे बात करेगा। धन्यवाद।',
  DUE_WRONG: 'माफ़ कीजिए, आपको परेशानी हुई। इस नंबर पर अब रिमाइंडर कॉल नहीं आएगी। धन्यवाद।',
  DUE_LATER: 'ठीक है, हम बाद में बात कर लेंगे। धन्यवाद।',
  DUE_STOP: 'ठीक है, अब आपको रिमाइंडर नहीं आएगा। धन्यवाद।',
});
// The caller must always hear these, even with every AI service down, so startup reports them if missing.
export const ESSENTIAL_LINES = ['GREETING', 'VOICEMAIL', 'VOICEMAIL_THANKS', 'TRANSFER', 'CLOSING'];
/** Lines the model is allowed to ask for. The rest are played only by the call logic. */
export const MODEL_LINES = ['NONE', 'ANYTHING_ELSE', 'ASK_ITEM', 'ASK_QTY', 'ASK_NAME', 'ASK_PHONE', 'ASK_CORRECTION', 'REPEAT', 'NO_PRICE'];
