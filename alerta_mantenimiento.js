// Sunny.EMC: SIMULACIÓN de alerta predictiva de mantenimiento.
// Idea: una sola predicción no basta; la alerta sale del historial de diagnósticos del último mes.
// El historial es GENERADO. No son lecturas del panel y no se lee ni se escribe en Firebase.
// Los criterios son decisiones de diseño, no validadas con fallas ni mantenimientos reales.
(function (root) {
  const C = {
    DIAS: 30,
    MIN_VENTANAS: 20,     // con menos ventanas de 30 s, el día no se cuenta
    UMBRAL_DIA: 50,       // % de "requiere inspección" para considerar anómalo un día
    DIAS_RECIENTES: 7,
    MIN_RECIENTES: 5,     // días con datos necesarios entre los últimos 7
    MIN_DIAS_ANOMALOS: 5, // de los últimos 7: falla persistente
    UMBRAL_SOMBRA: 25,    // % de "sombra parcial" para contar un día con sombra
    MIN_DIAS_SOMBRA: 4,   // de los últimos 7: sombra recurrente
    DIAS_TENDENCIA: 14,
    MIN_TENDENCIA: 10,    // días con datos necesarios para ajustar la tendencia
    MIN_PENDIENTE: 1,     // puntos porcentuales por día
    MIN_R2: 0.5,          // la recta debe explicar la subida (evita alarmar por un pico)
    MIN_NIVEL: 25,        // % actual mínimo según la recta
    HORIZONTE: 14         // días hacia adelante que se consideran
  };

  const ESCENARIOS = {
    progresivo: 'Anomalía que crece (p. ej. suciedad)',
    estable: 'Panel estable con un pico aislado',
    sombra: 'Sombra que se repite'
  };

  // Generador con semilla: la demostración sale igual cada vez
  function azar(semilla) {
    let a = semilla >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Un registro por día: cuántas ventanas evaluó el clasificador y cuántas marcó de cada tipo
  function generarHistorial(escenario, hoy = new Date()) {
    const r = azar({ progresivo: 11, estable: 23, sombra: 37 }[escenario]);
    const ruido = (amplitud) => (r() * 2 - 1) * amplitud;
    return Array.from({ length: C.DIAS }, (_, d) => {
      const fecha = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() - (C.DIAS - 1 - d));
      if (d === 8 || d === 19) return { fecha, total: 0, inspeccion: 0, sombra: 0 }; // sin mediciones
      const total = Math.round(60 + r() * 80);
      let inspeccion = 14 + ruido(5), sombra = 1.5 + ruido(1.5);
      if (escenario === 'progresivo' && d > 15) inspeccion = 15 + (d - 15) * 1.8 + ruido(3);
      if (escenario === 'estable' && d === 26) inspeccion = 72;
      if (escenario === 'sombra' && d >= 21) sombra = d === 24 ? 5 : 40 + ruido(8);
      return {
        fecha, total,
        inspeccion: Math.round(total * inspeccion / 100),
        sombra: Math.round(total * sombra / 100)
      };
    });
  }

  // Recta por mínimos cuadrados
  function ajustar(puntos) {
    const n = puntos.length;
    const mx = puntos.reduce((s, p) => s + p.x, 0) / n, my = puntos.reduce((s, p) => s + p.y, 0) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (const p of puntos) {
      sxy += (p.x - mx) * (p.y - my); sxx += (p.x - mx) ** 2; syy += (p.y - my) ** 2;
    }
    const pendiente = sxy / sxx;
    return { pendiente, base: my - pendiente * mx, r2: syy ? (sxy * sxy) / (sxx * syy) : 0 };
  }

  function evaluarHistorial(historial) {
    const dias = historial.map((d, x) => {
      const valido = d.total >= C.MIN_VENTANAS;
      return {
        ...d, x, valido,
        pInspeccion: valido ? 100 * d.inspeccion / d.total : null,
        pSombra: valido ? 100 * d.sombra / d.total : null
      };
    });
    const ultimo = dias.length - 1;
    const recientes = dias.slice(-C.DIAS_RECIENTES).filter(d => d.valido);
    const paraTendencia = dias.slice(-C.DIAS_TENDENCIA).filter(d => d.valido);
    if (recientes.length < C.MIN_RECIENTES || paraTendencia.length < C.MIN_TENDENCIA) {
      return { nivel: 'sin_datos', dias };
    }

    const anomalos = recientes.filter(d => d.pInspeccion >= C.UMBRAL_DIA).length;
    const conSombra = recientes.filter(d => d.pSombra >= C.UMBRAL_SOMBRA).length;
    const recta = ajustar(paraTendencia.map(d => ({ x: d.x, y: d.pInspeccion })));
    const nivelHoy = recta.base + recta.pendiente * ultimo;
    const sube = recta.pendiente >= C.MIN_PENDIENTE && recta.r2 >= C.MIN_R2 && nivelHoy >= C.MIN_NIVEL;
    const faltan = sube ? Math.max(1, Math.ceil((C.UMBRAL_DIA - nivelHoy) / recta.pendiente)) : null;
    const promedio = recientes.reduce((s, d) => s + d.pInspeccion, 0) / recientes.length;

    let nivel = 'sin_alerta';
    if (anomalos >= C.MIN_DIAS_ANOMALOS) nivel = 'mantenimiento';
    else if (conSombra >= C.MIN_DIAS_SOMBRA) nivel = 'sombra';
    else if (sube && faltan <= C.HORIZONTE) nivel = 'predictiva';
    else if (anomalos > 0 || conSombra > 0) nivel = 'observacion';

    return { nivel, dias, anomalos, conSombra, conDatos: recientes.length, promedio, recta, nivelHoy, sube, faltan };
  }

  function textos(e) {
    const dec = (n) => n.toFixed(1);
    switch (e.nivel) {
      case 'mantenimiento': return {
        titulo: 'Mantenimiento recomendado',
        mensaje: `La anomalía es persistente: ${e.anomalos} de los últimos ${e.conDatos} días con datos superaron el umbral. Programar limpieza e inspección.`
      };
      case 'sombra': return {
        titulo: 'Alerta: sombra recurrente',
        mensaje: `Hubo sombra parcial en ${e.conSombra} de los últimos ${e.conDatos} días con datos. Revisar si hay una obstrucción fija o que aparece a ciertas horas.`
      };
      case 'predictiva': return {
        titulo: `Alerta predictiva: mantenimiento en ~${e.faltan} día${e.faltan === 1 ? '' : 's'}`,
        mensaje: `Los diagnósticos de "requiere inspección" suben ${dec(e.recta.pendiente)} puntos por día. Si la tendencia sigue igual, llegarían al ${C.UMBRAL_DIA}% en ~${e.faltan} día${e.faltan === 1 ? '' : 's'}. Planificar limpieza e inspección.`
      };
      case 'observacion': return {
        titulo: 'En observación: sin mantenimiento todavía',
        mensaje: 'Hubo anomalías en algún día reciente, pero no son persistentes ni muestran una tendencia sostenida. Un evento aislado no basta para pedir mantenimiento.'
      };
      case 'sin_datos': return {
        titulo: 'Historial insuficiente',
        mensaje: 'Faltan días con suficientes mediciones para evaluar una tendencia.'
      };
      default: return {
        titulo: 'Sin alerta de mantenimiento',
        mensaje: 'No hay anomalías persistentes ni una tendencia de aumento en el historial.'
      };
    }
  }

  // ---------------------------------------------------------------- interfaz
  const COLOR_INSPECCION = '#a88e00', COLOR_SOMBRA = '#3987e5';
  const ESTILOS = {
    mantenimiento: { borde: 'border-brand-yellow/60', texto: 'text-brand-yellow', icono: 'wrench' },
    predictiva: { borde: 'border-brand-yellow/60', texto: 'text-brand-yellow', icono: 'trending-up' },
    sombra: { borde: 'border-brand-yellow/60', texto: 'text-brand-yellow', icono: 'cloud-sun' },
    observacion: { borde: 'border-neutral-700', texto: 'text-neutral-200', icono: 'eye' },
    sin_alerta: { borde: 'border-emerald-500/30', texto: 'text-emerald-400', icono: 'check-circle-2' },
    sin_datos: { borde: 'border-neutral-800', texto: 'text-neutral-300', icono: 'clock' }
  };
  let grafica = null;
  const el = (id) => document.getElementById(id);
  const corta = (f) => `${String(f.getDate()).padStart(2, '0')}/${String(f.getMonth() + 1).padStart(2, '0')}`;

  function dibujar(e) {
    const serie = (campo) => e.dias.map(d => (d.valido ? Number(d[campo].toFixed(1)) : null));
    const opciones = {
      chart: { type: 'bar', stacked: true, height: 260, background: 'transparent', toolbar: { show: false }, zoom: { enabled: false }, fontFamily: 'Inter, sans-serif' },
      theme: { mode: 'dark' },
      series: [
        { name: 'Requiere inspección', data: serie('pInspeccion') },
        { name: 'Sombra parcial', data: serie('pSombra') }
      ],
      colors: [COLOR_INSPECCION, COLOR_SOMBRA],
      plotOptions: { bar: { columnWidth: '70%', borderRadius: 3, borderRadiusApplication: 'end', borderRadiusWhenStacked: 'last' } },
      stroke: { show: true, width: 1, colors: ['#0a0a0a'] },
      dataLabels: { enabled: false },
      xaxis: { categories: e.dias.map(d => corta(d.fecha)), tickAmount: 6, labels: { rotate: 0, hideOverlappingLabels: true, style: { colors: '#a1a1aa', fontSize: '10px' } }, axisTicks: { show: false } },
      yaxis: { min: 0, max: 100, tickAmount: 4, labels: { formatter: v => `${Math.round(v)}%`, style: { colors: '#a1a1aa', fontSize: '10px' } } },
      grid: { borderColor: '#1f1f24' },
      legend: { position: 'bottom', labels: { colors: '#d4d4d8' } },
      tooltip: { theme: 'dark', shared: true, intersect: false, y: { formatter: v => (v == null ? 'sin datos' : `${v.toFixed(1)}% de las ventanas`) } },
      annotations: { yaxis: [{ y: C.UMBRAL_DIA, borderColor: '#a1a1aa', strokeDashArray: 5, label: { text: `Umbral de "requiere inspección" (${C.UMBRAL_DIA}%)`, position: 'left', textAnchor: 'start', borderColor: 'transparent', style: { background: '#0a0a0a', color: '#d4d4d8', fontSize: '10px' } } }] }
    };
    if (grafica) grafica.destroy();
    grafica = new ApexCharts(el('alerta-grafica'), opciones);
    grafica.render();
  }

  function mostrarCriterios(e) {
    if (e.nivel === 'sin_datos') { el('alerta-criterios').innerHTML = ''; return; }
    const filas = [
      [e.anomalos >= C.MIN_DIAS_ANOMALOS, 'Anomalía persistente', `${e.anomalos} de ${e.conDatos} días recientes sobre ${C.UMBRAL_DIA}% (activa con ${C.MIN_DIAS_ANOMALOS})`],
      [e.conSombra >= C.MIN_DIAS_SOMBRA, 'Sombra recurrente', `${e.conSombra} de ${e.conDatos} días recientes con sombra en ${C.UMBRAL_SOMBRA}% o más (activa con ${C.MIN_DIAS_SOMBRA})`],
      [e.sube && e.faltan <= C.HORIZONTE, 'Tendencia de aumento (14 días)', `${e.recta.pendiente.toFixed(1)} puntos/día, R² ${e.recta.r2.toFixed(2)}, nivel actual según la recta ${e.nivelHoy.toFixed(0)}% (mínimos: ${C.MIN_PENDIENTE}, ${C.MIN_R2} y ${C.MIN_NIVEL}%; cruce en ${C.HORIZONTE} días o menos)`]
    ];
    el('alerta-criterios').innerHTML = filas.map(([cumple, nombre, detalle]) => `
      <div class="p-2.5 rounded-lg bg-neutral-900/50 border ${cumple ? 'border-brand-yellow/40' : 'border-neutral-800/60'}">
        <span class="text-[11px] font-mono font-bold ${cumple ? 'text-brand-yellow' : 'text-neutral-300'}">${cumple ? '● SE CUMPLE' : '○ NO SE CUMPLE'} · ${nombre}</span>
        <span class="block text-[11px] text-neutral-400 mt-1">${detalle}</span>
      </div>`).join('');
  }

  function mostrarTabla(e) {
    el('alerta-tabla').innerHTML = e.dias.map(d => `
      <tr class="border-t border-neutral-900">
        <td class="py-1 pr-3">${corta(d.fecha)}</td>
        <td class="py-1 pr-3">${d.total}</td>
        <td class="py-1 pr-3">${d.valido ? d.pInspeccion.toFixed(1) + '%' : 'sin datos'}</td>
        <td class="py-1">${d.valido ? d.pSombra.toFixed(1) + '%' : 'sin datos'}</td>
      </tr>`).join('');
  }

  function simular() {
    const e = evaluarHistorial(generarHistorial(el('alerta-escenario').value));
    const estilo = ESTILOS[e.nivel], t = textos(e);
    el('alerta-resultado').classList.remove('hidden');
    el('alerta-estado').className = `p-4 rounded-xl bg-neutral-950/80 border ${estilo.borde}`;
    el('alerta-icono').className = `flex items-center ${estilo.texto}`;
    el('alerta-icono').innerHTML = `<i data-lucide="${estilo.icono}" class="w-4 h-4"></i>`;
    el('alerta-titulo').className = `font-bold text-sm tracking-wide uppercase font-mono ${estilo.texto}`;
    el('alerta-titulo').innerText = t.titulo;
    el('alerta-mensaje').innerText = t.mensaje;
    mostrarCriterios(e);
    mostrarTabla(e);
    dibujar(e);
    if (root.lucide) root.lucide.createIcons();
  }

  const api = { CRITERIOS: C, ESCENARIOS, generarHistorial, evaluarHistorial, textos, simular };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AlertaMantenimiento = api;
})(this);
