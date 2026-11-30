// Ejecuta el XGBoost de Sunny.EMC en el navegador (sin servidor).
// El modelo (modelo_web.json) lo genera ml/entrenar.py. Entrenado con fallas SIMULADAS.
// Las variables deben coincidir con caracteristicas() de ml/etl.py.
(function (root) {
  const media = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const desviacion = (a) => { const m = media(a); return Math.sqrt(media(a.map(x => (x - m) ** 2))); };
  const pendiente = (a) => {
    const mx = (a.length - 1) / 2, my = media(a);
    let num = 0, den = 0;
    a.forEach((y, x) => { num += (x - mx) * (y - my); den += (x - mx) ** 2; });
    return num / den;
  };

  // w: arreglo de registros crudos de Firebase {volt, luz, tds, tdht, hum}
  function caracteristicas(w) {
    const v = w.map(r => r.volt), luz = w.map(r => r.luz);
    return {
      volt_media: media(v), volt_std: desviacion(v),
      volt_min: Math.min(...v), volt_max: Math.max(...v),
      volt_pendiente: pendiente(v),
      volt_salto_max: Math.max(...v.slice(1).map((x, k) => Math.abs(x - v[k]))),
      luz_media: media(luz), luz_std: desviacion(luz), luz_pendiente: pendiente(luz),
      volt_por_luz: media(v) / media(luz),
      temp_ds18b20: media(w.map(r => r.tds)), temp_dht11: media(w.map(r => r.tdht)),
      humedad: media(w.map(r => r.hum))
    };
  }

  // Probabilidad de cada clase a partir de las variables de una ventana
  function probabilidades(modelo, x) {
    const fila = modelo.variables.map(n => Math.fround(x[n]));
    const margen = modelo.margen_base.slice();
    for (const t of modelo.arboles) {
      let n = 0;
      while (t.izq[n] !== -1) n = fila[t.var[n]] < Math.fround(t.val[n]) ? t.izq[n] : t.der[n];
      margen[t.clase] += t.val[n];
    }
    const max = Math.max(...margen);
    const e = margen.map(m => Math.exp(m - max));
    const suma = e.reduce((s, y) => s + y, 0);
    return e.map(y => y / suma);
  }

  // --- Reglas de decisión sobre el modelo (si se reentrena, revisar estos valores) ---
  const V_ALTO = 4.5;             // V: sobre lo habitual en normal (95 % queda bajo 4.29 V)
  const V_PISO = 3.9;             // V: bajo esto casi no hay lecturas normales (1 %)
  const CORTE_MAX_MS = 60000;     // corte que ya no permite juntar lecturas en una ventana
  const SALTO_MAX = 0.6;         // V entre lecturas: ninguna ventana normal pasó de 0.54
  const SUAVIZADO = 1.5;          // temperatura que mejor calibró dejando un día fuera
  const CONF_MAX = 0.85;          // la confianza mostrada nunca pasa de esto
  const CONF_MAX_FUERA = 0.65;    // ni de esto con temperatura no vista al entrenar
  const UMBRAL_ALARMA = 0.70;     // probabilidad suavizada mínima para pedir mantenimiento
  const RANGO_TEMP = [22.4, 32.4]; // °C del DS18B20 en el entrenamiento
  const MARGEN_TEMP = 2;

  // Acerca las probabilidades a partes iguales hasta que ninguna pase del tope (no cambia el orden)
  function limitar(p, tope) {
    const mayor = Math.max(...p), parejo = 1 / p.length;
    if (mayor <= tope) return p;
    const k = (tope - parejo) / (mayor - parejo);
    return p.map(y => parejo + (y - parejo) * k);
  }

  // Devuelve {motivo} si no se puede dar un estado, {regla: 'alto'} si decide el voltaje,
  // o el resultado del modelo. p va agrupada: [normal, requiere inspección, sombra parcial]
  function evaluar(modelo, w) {
    const ok = (z) => typeof z === 'number' && isFinite(z) && z > -900;
    if (!w.every(r => ['volt', 'luz', 'tds', 'tdht', 'hum'].every(k => ok(r[k])))) return { motivo: 'sensor' };
    // Con un corte largo en medio, la ventana mezcla sesiones distintas
    for (let k = w.length - 1; k > 0; k--) {
      if (w[k].ts - w[k - 1].ts > CORTE_MAX_MS) return { motivo: 'corte', nuevas: w.length - k };
    }
    const x = caracteristicas(w);
    const enTope = w.filter(r => r.volt >= modelo.v_tope).length;
    // Las fallas bajan el voltaje: si está alto (incluso al tope), se considera normal
    // También si toca el tope y ninguna lectura baja del piso (bajadas cortas a pleno sol)
    if ((x.volt_media >= V_ALTO && w[w.length - 1].volt >= V_PISO) || (enTope > 0 && x.volt_min >= V_PISO)) {
      return { regla: 'alto', x, enTope };
    }
    if (x.volt_salto_max > SALTO_MAX || enTope > 0) return { motivo: 'inestable', x };
    const [min, max] = modelo.rango_volt_media;
    if (x.volt_media < min || x.volt_media > max) return { motivo: 'rango' };

    const suave = probabilidades(modelo, x).map(y => y ** (1 / SUAVIZADO));
    const suma = suave.reduce((s, y) => s + y, 0);
    const [n, optica, sombra, serie] = suave.map(y => y / suma);
    // Pérdida óptica y resistencia en serie van juntas: el modelo las confunde
    const grupos = [n, optica + serie, sombra];
    const clase = grupos.indexOf(Math.max(...grupos));
    const fueraTemp = x.temp_ds18b20 < RANGO_TEMP[0] - MARGEN_TEMP || x.temp_ds18b20 > RANGO_TEMP[1] + MARGEN_TEMP;
    return {
      x, clase, fueraTemp, rangoTemp: RANGO_TEMP,
      // "Requiere inspección" es un efecto de pocos %, igual al del calor: no alarma fuera de temperatura
      concluyente: clase === 0 || (grupos[clase] >= UMBRAL_ALARMA && !(clase === 1 && fueraTemp)),
      p: limitar(grupos, fueraTemp ? CONF_MAX_FUERA : CONF_MAX)
    };
  }

  const api = { caracteristicas, probabilidades, evaluar };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ModeloSolar = api;
})(this);
