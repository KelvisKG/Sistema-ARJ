// =====================================================================
// ARJ - Store Central Pinia (Vue 3)
//
// Reglas de esta capa:
//   · La sesión, el rol y la empresa salen del perfil en Supabase (C-05/C-06).
//   · Nada se marca como "guardado" hasta que la base de datos lo confirma.
//   · El dinero se calcula con services/cobros.js (modelo del monolito v13).
// =====================================================================
import { defineStore } from 'pinia';
import * as db from '../services/supabase.js';
import { cargarDatosLocal } from '../services/persistence.js';
import {
  precioConTier, precioBaseItem, costoLanded, sinFob, bcvAVerde, verdeABcv, fmtUSD, fmtTasa, dtoDivisaNeutro as _neutro,
  dtoDivisaPct as _pct, dtoDivisaExcedentePct, factorLandedDe, origenDe
} from '../services/pricing.js';
import {
  totalesCarrito, faltaPorPagar, montoParaCompletar, resumenEmision, pagosParaBD, monedaDeMetodo,
  requiereReferencia, calcularAbono
} from '../services/cobros.js';
import { esHoyVE, periodoDe } from '../services/fechas.js';
import { MAX_FOTOS, comprimirImagen, nombreFoto } from '../services/monolito.js';
import { clienteConRif } from '../services/validators.js';

const carritoVacio = () => ({
  cliente_id: null,
  cliente_nombre: '',
  tier: 'Publico',
  tipo_pago: 'contado',
  dias_credito: 30,
  notas: '',
  descuento_manual: 0,
  descuento_motivo: '',
  pidio_fiscal: false,
  cobrar_verde: null,        // cobro redondo en efectivo (v13.22)
  cotizacion_origen: null,   // { id, num } si viene de una cotización (A-10)
  items: [],
  pagos: []                  // [{ metodo, moneda: 'USD'|'Bs', monto, ref }]
});

// Módulos apagados por pedido de JJ (nov-2026). Su código se conserva: para volver a
// usarlos basta con sacarlos de esta lista y devolver su botón en HeaderNav.
const MODULOS_DESACTIVADOS = ['turnos', 'alertas'];

const empresaDePerfil = e => (e === 'dist' || e === 'distribuidora') ? 'distribuidora' : (e === 'directa' ? 'directa' : 'ambas');

export const useArjStore = defineStore('arj', {
  state: () => ({
    // Sesión (solo desde Supabase)
    verificandoSesion: true,
    autenticado: false,
    perfil: null,              // fila de `perfiles`
    rol: 'vendedor',
    usuarioNombre: '',
    empresaPermitida: 'ambas', // 'ambas' | 'directa' | 'distribuidora'

    // Empresa activa
    empresa: 'directa',
    empresaDestino: '',
    mostrandoTransicionEmpresa: false,

    vistaActiva: 'facturacion',

    // Tasas (de configuracion). dto_divisa null = brecha del día (C-10)
    tasa_bcv: 0,
    tasa_par: 0,
    tasas_actualizadas: null,
    bcv_actualizada: null,     // sql/13: última vez que la BCV cambió sola
    bcv_fecha_valor: null,     // fecha de vigencia que publica el BCV
    dto_divisa: null,
    reloj: Date.now(),         // fuerza a reevaluar "confirmadas hoy" al cambiar el día

    // Conectividad
    supabaseConectado: false,
    errorCarga: '',
    cargando: false,
    procesando: false,         // evita doble envío en operaciones de dinero

    // Datos
    configuracion: null,
    sistemas: [],
    productos: [],
    clientes: [],
    todasFacturas: [],
    presupuestos: [],
    movimientos: [],           // kardex visible de la sesión (lo histórico vive en BD)
    movimientosDinero: [],
    embarques: [],
    turnos: [],
    bitacora: [],
    favoritos: [],

    carrito: carritoVacio(),

    toast: { visible: false, mensaje: '', tipo: 'info' },

    busquedaFacturacion: '',
    busquedaInventario: '',
    filtroSistema: '',
    filtroMarca: '',

    // Modales
    modoCajaActivo: false,
    modalFacturaActivo: false,
    facturaReciente: null,
    modalTraspasoActivo: false,
    modalNotasActivo: false,
    modalRecepcionActivo: false,
    modalRecepcionesActivo: false,   // historial de recepciones y conteos (v13.21)
    modalEmbarquesActivo: false,
    modalComprasActivo: false,
    modalNotaCreditoActivo: false,
    facturaNC: null,
    modalEditProdActivo: false,
    productoSeleccionado: null,
    modalDtoDivisaActivo: false,
    modalDtoManualActivo: false,
    modalAnularActivo: false,
    facturaAAnular: null,
    modalNuevoClienteActivo: false,
    modalListaPreciosActivo: false,
    dialogo: null,                   // diálogo abierto (DialogoModal)
    modalEmitirActivo: false,
    emitirBloqueo: '',               // motivo por el que no se puede emitir
    emitirNegativos: [],             // renglones que superan el stock
    modalPresupuestoActivo: false,
    presupuestoSeleccionado: null
  }),

  getters: {
    esGerente: s => s.rol === 'gerente',
    // Búsqueda por id sin recorrer el catálogo en cada fila
    productoPorId: s => new Map(s.productos.map(p => [p.id, p])),
    // sql/12: compras nacionales y embarques comparten tabla; cada ventana usa su lista
    embarquesImportados: s => s.embarques.filter(e => e.tipo !== 'nacional'),
    comprasNacionales: s => s.embarques.filter(e => e.tipo === 'nacional'),
    // Marcas de los productos activos con cuántos tiene cada una (v13.11: se acota por marca)
    marcasCatalogo: s => {
      const n = {};
      s.productos.forEach(p => { const m = (p.marca || '').trim(); if (m && p.activo !== false) n[m] = (n[m] || 0) + 1; });
      return Object.keys(n).sort().map(m => ({ marca: m, n: n[m] }));
    },
    puedeCambiarEmpresa: s => s.empresaPermitida === 'ambas',
    // Perfil distribuidora (sql/11): distribuidora externa, marcada en su perfil.
    // Solo ve productos importados y sus propios clientes, facturas y cotizaciones.
    esPerfilDistribuidora: s => s.rol !== 'gerente' && !!(s.perfil && s.perfil.es_distribuidora),

    // C-09: confirmación compartida por todas las terminales, en hora de Venezuela
    tasasConfirmadasHoy: s => {
      void s.reloj;
      return !!s.tasas_actualizadas && esHoyVE(s.tasas_actualizadas);
    },
    tasasCargadas: s => s.tasa_bcv > 0 && s.tasa_par > 0,

    estadoTasas: s => ({ tasa_bcv: s.tasa_bcv, tasa_par: s.tasa_par, dto_divisa: s.dto_divisa, cobrar_verde: s.carrito.cobrar_verde }),
    brechaParaleloBCV: s => (s.tasa_bcv > 0 ? s.tasa_par / s.tasa_bcv : 1),
    dtoDivisaNeutro() { return _neutro(this.estadoTasas); },
    dtoDivisaPct() { return _pct(this.estadoTasas); },
    dtoDivisaExcedente() { return dtoDivisaExcedentePct(this.estadoTasas); },

    totales() { return totalesCarrito(this.carrito.items, this.estadoTasas); },
    totalItemsCarrito: s => s.carrito.items.reduce((a, it) => a + (parseInt(it.cant) || 0), 0),
    subtotalCarrito: s => s.carrito.items.reduce((a, it) => a + it.cant * precioBaseItem(it), 0),
    totalCarritoUSD() { return this.totales.subtotal; },
    totalCarritoBs() { return this.totales.totalBs; },
    totalCarritoEfectivoVerde() { return this.totales.totalUsd; },
    faltaPorPagarUSD() { return faltaPorPagar(this.carrito.pagos, this.totales); },
    totalPagadoCarritoUSD() { return Math.max(0, this.totales.subtotal - this.faltaPorPagarUSD); },

    margenCarritoPct() {
      const venta = this.totales.subtotal;
      if (venta <= 0) return 0;
      const costo = this.carrito.items.reduce((a, it) => a + it.cant * costoLanded(it, this.productos), 0);
      return costo > 0 ? Math.round(((venta - costo) / venta) * 100) : 0;
    },

    facturasCobrar: s => s.todasFacturas.filter(f => f.estado !== 'pagada' && f.estado !== 'anulada' && f.saldo_pendiente > 0.009),

    totalDeudaActiva() {
      return this.facturasCobrar.filter(f => f.empresa === this.empresa).reduce((a, f) => a + f.saldo_pendiente, 0);
    },

    ventasRecientes: s => s.todasFacturas.slice(0, 20),
    equipo_ventas: s => (s.configuracion && s.configuracion.equipo) || [],
    metas_hist: s => (s.configuracion && s.configuracion.metas_hist) || {},
    turnoActual: s => s.turnos.find(t => t.estado === 'abierto' && t.usuario_id === (s.perfil && s.perfil.id)) || null
  },

  actions: {
    // ═══════════════ SESIÓN ═══════════════
    async restaurarSesion() {
      this.verificandoSesion = true;
      try {
        const r = await db.obtenerPerfilSesion();
        if (r.ok) {
          this._aplicarPerfil(r.perfil);
          await this.initApp();
        }
      } finally {
        this.verificandoSesion = false;
      }
    },

    async iniciarSesion(email, password) {
      this.cargando = true;
      try {
        const r = await db.iniciarSesion(email, password);
        if (!r.ok) return r;
        this._aplicarPerfil(r.perfil);
        await this.initApp();
        this.logBitacora('sesion', `${this.usuarioNombre} inició sesión como ${this.rol.toUpperCase()}`);
        this.notif(`Bienvenido ${this.usuarioNombre}`, 'success');
        return { ok: true };
      } finally {
        this.cargando = false;
      }
    },

    _aplicarPerfil(perfil) {
      this.perfil = perfil;
      this.rol = perfil.rol === 'gerente' ? 'gerente' : 'vendedor';
      this.usuarioNombre = perfil.nombre_display || 'Usuario';
      this.empresaPermitida = this.esPerfilDistribuidora ? 'distribuidora' : empresaDePerfil(perfil.empresa);
      // A-02: el vendedor entra directo a SU empresa
      this._fijarEmpresa(this.empresaPermitida === 'ambas' ? 'directa' : this.empresaPermitida);
      this.autenticado = true;
    },

    _fijarEmpresa(emp) {
      this.empresa = emp;
      if (typeof document !== 'undefined') {
        document.body.classList.remove('empresa-directa', 'empresa-distribuidora');
        document.body.classList.add(`empresa-${emp}`);
      }
    },

    async logout() {
      if (this.autenticado) this.logBitacora('sesion', `${this.usuarioNombre} cerró sesión`);
      await db.cerrarSesion();
      const tema = localStorage.getItem('arj_tema');
      const letra = localStorage.getItem('arj_letra');
      localStorage.clear();
      if (tema) localStorage.setItem('arj_tema', tema);
      if (letra) localStorage.setItem('arj_letra', letra);
      // Recargar la página borra toda la memoria del navegador (igual que el monolito)
      window.location.reload();
    },

    // ═══════════════ CARGA ═══════════════
    async initApp() {
      this.cargando = true;
      try {
        cargarDatosLocal(this);
        const d = await db.cargarDatosCompletos({ carteraPropia: this.esPerfilDistribuidora });
        if (!d.conectado) {
          this.supabaseConectado = false;
          this.errorCarga = d.error || 'No se pudo conectar con la base de datos';
          this.notif('Sin conexión con la base de datos: ' + this.errorCarga, 'error');
          return;
        }
        this.errorCarga = '';
        this.productos = this._productosDelPerfil(d.productos);
        this.clientes = this._delPerfil(d.clientes);
        this.todasFacturas = this._delPerfil(d.todasFacturas);
        this.presupuestos = this._delPerfil(d.presupuestos);
        this.embarques = d.embarques;
        this.sistemas = d.sistemas;
        this.bitacora = d.bitacora;
        this._aplicarConfiguracion(d.configuracion);
        this.supabaseConectado = true;
        this._iniciarRelojYRed();
        this.refrescarTasaBcv();
      } catch (e) {
        console.error('[ARJ] Error inicializando:', e);
        this.supabaseConectado = false;
      } finally {
        this.cargando = false;
      }
    },

    _aplicarConfiguracion(cfg) {
      if (!cfg) return;
      this.configuracion = cfg;
      this.tasa_bcv = cfg.tasa_bcv;
      this.tasa_par = cfg.tasa_par;
      this.tasas_actualizadas = cfg.tasas_actualizadas;
      this.bcv_actualizada = cfg.bcv_actualizada || null;
      this.bcv_fecha_valor = cfg.bcv_fecha_valor || null;
    },

    _iniciarRelojYRed() {
      if (this._escuchando) return;
      this._escuchando = true;
      setInterval(() => { this.reloj = Date.now(); }, 60000);
      // La BCV cambia sola en el servidor (sql/13): se trae cada 10 minutos, solo
      // con la pestaña a la vista; al volver a ella se trae enseguida
      setInterval(() => { if (!document.hidden) this.refrescarTasaBcv(); }, 10 * 60000);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this.refrescarTasaBcv(); });
      window.addEventListener('online', async () => {
        if (!this.autenticado) return;
        this.notif('Conexión recuperada. Actualizando datos...', 'info');
        await this.initApp();
      });
      window.addEventListener('offline', () => {
        this.supabaseConectado = false;
        this.notif('Sin conexión: no se puede facturar, cobrar ni modificar inventario hasta que vuelva.', 'warning');
      });
    },

    // Con `ids` solo se traen esas filas y se reemplazan en la lista (más liviano
    // que bajar todo el catálogo después de cada venta)
    async recargarProductos(ids) {
      try {
        if (!ids || !ids.length) { this.productos = this._productosDelPerfil(await db.cargarProductos()); return; }
        const nuevos = this._productosDelPerfil(await db.cargarProductos(ids));
        const set = new Set(ids);
        const porId = new Map(nuevos.map(p => [p.id, p]));
        this.productos = this.productos.filter(p => !set.has(p.id) || porId.has(p.id)).map(p => porId.get(p.id) || p);
      } catch (e) { console.warn('[ARJ] recargar productos:', e); }
    },
    async recargarClientes(ids) {
      try {
        if (!ids || !ids.length) { this.clientes = this._delPerfil(await db.cargarClientes()); return; }
        const porId = new Map(this._delPerfil(await db.cargarClientes(ids)).map(c => [c.id, c]));
        this.clientes = this.clientes.map(c => porId.get(c.id) || c);
      } catch (e) { console.warn('[ARJ] recargar clientes:', e); }
    },
    async recargarFacturas() {
      try { this.todasFacturas = this._delPerfil(await db.cargarFacturasRecientes()); } catch (e) { console.warn('[ARJ] recargar facturas:', e); }
    },
    async recargarCotizaciones() {
      try { this.presupuestos = this._delPerfil(await db.cargarCotizaciones()); } catch (e) { console.warn('[ARJ] recargar cotizaciones:', e); }
    },
    async recargarEmbarques() {
      try { this.embarques = await db.cargarEmbarques(); } catch (e) { console.warn('[ARJ] recargar embarques:', e); }
    },
    async recargarConfiguracion() {
      try { this._aplicarConfiguracion(await db.cargarConfiguracion()); } catch (e) { console.warn('[ARJ] recargar config:', e); }
    },

    // La seguridad real está en la base (sql/11). Esto es una segunda capa: lo que
    // el perfil distribuidora no debe ver se quita al cargar, así todas las
    // pantallas quedan filtradas igual aunque la base aún no tenga el script.
    _productosDelPerfil(lista) {
      if (!this.esPerfilDistribuidora) return lista;
      return lista.filter(p => origenDe(p) === 'importado');
    },
    // Clientes, facturas y cotizaciones: solo las filas de las que es dueño
    _delPerfil(lista) {
      if (!this.esPerfilDistribuidora) return lista;
      return lista.filter(x => x.propietario === this.perfil.id);
    },

    // Guardia común para operaciones que escriben en la BD
    _exigirConexion(accion) {
      if (!this.supabaseConectado || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        this.notif(`❌ ${accion} bloqueado: sin conexión a la base de datos.`, 'error');
        return false;
      }
      return true;
    },
    _exigirGerente(accion) {
      if (this.rol !== 'gerente') {
        this.notif(`Solo el gerente puede ${accion}`, 'error');
        return false;
      }
      return true;
    },

    // ═══════════════ UI ═══════════════
    // Diálogos propios en lugar de confirm/alert/prompt del navegador
    _abrirDialogo(tipo, opciones) {
      if (this.dialogo) this.responderDialogo(null);   // nunca quedan dos promesas colgadas
      return new Promise(resolver => { this.dialogo = { ...opciones, tipo, resolver }; });
    },
    responderDialogo(valor) {
      const d = this.dialogo;
      if (!d) return;
      this.dialogo = null;
      if (d.tipo === 'confirmar') d.resolver(valor === true);
      else if (d.tipo === 'pedir') d.resolver(valor);
      else d.resolver();
    },
    confirmar(opciones) { return this._abrirDialogo('confirmar', opciones); },   // → true / false
    avisar(opciones) { return this._abrirDialogo('avisar', opciones); },
    pedirTexto(opciones) { return this._abrirDialogo('pedir', opciones); },      // → texto o null

    notif(mensaje, tipo = 'info') {
      this.toast.mensaje = mensaje;
      this.toast.tipo = tipo;
      this.toast.visible = true;
      setTimeout(() => { if (this.toast.mensaje === mensaje) this.toast.visible = false; }, tipo === 'error' ? 7000 : 4000);
    },

    logBitacora(tipo, mensaje, esAlerta = false) {
      const ahora = new Date();
      const reg = {
        id: Date.now() + Math.random(),
        fecha: ahora.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        fecha_completa: ahora.toLocaleDateString('es-VE') + ' ' + ahora.toLocaleTimeString('es-VE'),
        tipo,
        usuario: this.usuarioNombre,
        empresa: this.empresa,
        mensaje,
        esAlerta
      };
      this.bitacora.unshift(reg);
      if (this.autenticado && tipo !== 'sistema') db.guardarBitacoraEnSupabase(reg);
    },

    cambiarVista(vista) {
      if (MODULOS_DESACTIVADOS.includes(vista)) {
        this.notif('Ese módulo está desactivado', 'warning');
        return;
      }
      const soloGerente = ['movimientos', 'reportes', 'alertas', 'bitacora', 'exportar', 'config'];
      if (soloGerente.includes(vista) && this.rol !== 'gerente') {
        // JJ pidió saber si una distribuidora intenta ver de más
        if (this.esPerfilDistribuidora) this.logBitacora('seguridad', `Intentó abrir la sección "${vista}" (solo gerente)`, true);
        this.notif('Esa sección es solo para el gerente', 'error');
        return;
      }
      this.vistaActiva = vista;
    },

    // ═══════════════ EMPRESA (A-02) ═══════════════
    cambiarEmpresa(emp) {
      if (emp !== 'directa' && emp !== 'distribuidora') return;
      if (emp === this.empresa) return;
      if (!this.puedeCambiarEmpresa) {
        this.notif('Tu usuario solo opera en ' + (this.empresa === 'directa' ? 'Venta Directa' : 'Distribuidora'), 'error');
        return;
      }
      if (this.carrito.items.length > 0 || this.carrito.pagos.length > 0) {
        this.notif('Vacía la factura en curso antes de cambiar de empresa', 'warning');
        return;
      }
      this.empresaDestino = emp;
      this.mostrandoTransicionEmpresa = true;
      setTimeout(() => {
        this._fijarEmpresa(emp);
        this.carrito.tier = 'Publico';
        this.carrito.descuento_manual = 0;
        this.carrito.descuento_motivo = '';
        if (emp === 'distribuidora' && this.carrito.cliente_id) {
          const cli = this.clientes.find(c => c.id === this.carrito.cliente_id);
          if (cli && cli.nivel) this.carrito.tier = cli.nivel;
        }
        this.actualizarPreciosCarrito();
        this.logBitacora('empresa', `Cambio a ${emp === 'directa' ? 'ARJ Venta Directa' : 'Distribuidora ARJ'}`);
      }, 400);
      setTimeout(() => { this.mostrandoTransicionEmpresa = false; }, 1450);
    },

    // ═══════════════ TASAS (C-09) ═══════════════
    // Pide al servidor que consulte la tasa BCV oficial; si cambió, se aplica aquí
    async refrescarTasaBcv(manual = false) {
      if (!this.autenticado || !this.supabaseConectado) return false;
      let r;
      try { r = await db.refrescarTasaBcvBD(); } catch (e) { r = { ok: false, error: e.message }; }
      if (!r || !r.ok) {
        if (manual) this.notif('No se pudo actualizar la tasa BCV: ' + ((r && r.error) || 'sin respuesta'), 'error');
        return false;
      }
      this.bcv_actualizada = r.bcv_actualizada || this.bcv_actualizada;
      this.bcv_fecha_valor = r.bcv_fecha_valor || this.bcv_fecha_valor;
      const nueva = parseFloat(r.tasa_bcv) || 0;
      if (nueva > 0 && Math.abs(nueva - this.tasa_bcv) > 0.00001) {
        const antes = this.tasa_bcv;
        this.tasa_bcv = nueva;
        if (this.configuracion) Object.assign(this.configuracion, { tasa_bcv: nueva, bcv_actualizada: this.bcv_actualizada, bcv_fecha_valor: this.bcv_fecha_valor });
        this.actualizarVerdesCarrito();
        this.notif(`Tasa BCV actualizada: ${fmtTasa(antes)} → ${fmtTasa(nueva)}`, 'info');
        return true;
      }
      if (manual) this.notif('La tasa BCV ya está al día: ' + fmtTasa(this.tasa_bcv), 'success');
      return false;
    },

    async confirmarTasas(bcv = this.tasa_bcv, par = this.tasa_par) {
      if (!this._exigirGerente('confirmar las tasas')) return false;
      if (!this._exigirConexion('Confirmar tasas')) return false;
      const b = parseFloat(bcv), p = parseFloat(par);
      if (!(b > 0) || !(p > 0)) { this.notif('Las tasas deben ser números mayores que cero', 'error'); return false; }
      if (b > p) { this.notif('El BCV quedó por encima del paralelo. Revisa: normalmente es al revés.', 'error'); return false; }
      const r = await db.confirmarTasasBD(b, p);
      if (!r.ok) { this.notif('No se guardaron las tasas: ' + r.error, 'error'); return false; }
      this.tasa_bcv = b;
      this.tasa_par = p;
      this.tasas_actualizadas = r.tasas_actualizadas;
      if (this.configuracion) Object.assign(this.configuracion, { tasa_bcv: b, tasa_par: p, tasas_actualizadas: r.tasas_actualizadas });
      this.dto_divisa = null;
      this.logBitacora('precio', `Confirmó tasas: BCV Bs.${b} · Paralelo Bs.${p}`, true);
      this.notif('Tasas confirmadas. Las facturas ya emitidas mantienen su tasa congelada.', 'success');
      return true;
    },

    fijarDtoDivisa(pct) {
      if (!this._exigirGerente('ajustar el descuento por divisas')) return;
      this.dto_divisa = pct;
      const ex = this.dtoDivisaExcedente;
      this.logBitacora('precio', `Descuento por divisas ajustado a ${Number(pct).toFixed(1)}%` +
        (ex > 0.001 ? ` (${ex.toFixed(1)} pts por encima de la brecha)` : ' (conversión a la brecha)'), ex > 0.001);
      this.actualizarVerdesCarrito();
    },

    // ═══════════════ CARRITO ═══════════════
    agregarAlCarrito(prod, cant = 1) {
      // Perfil distribuidora: solo vende importados (el servidor también lo bloquea)
      if (this.esPerfilDistribuidora && origenDe(prod, this.productos) !== 'importado') {
        this.notif(`${prod.cod_alt} es de compra local: tu usuario solo vende productos importados`, 'error');
        return;
      }
      const n = Math.max(1, parseInt(cant) || 1);
      const stock = this.empresa === 'directa' ? (prod.stock_vd || 0) : (prod.stock_dist || 0);
      const idx = this.carrito.items.findIndex(it => it.id === prod.id);
      if (idx !== -1) {
        const item = this.carrito.items[idx];
        item.cant += n;
        if (item.cant > stock) this.notif(`'${prod.desc}' supera el stock disponible (${stock}). Se registrará como préstamo inter-empresa.`, 'warning');
        return;
      }
      const item = {
        id: prod.id,
        cod_alt: prod.cod_alt,
        cod_orig: prod.cod_orig,
        desc: prod.desc,
        marca: prod.marca,
        fob: prod.fob,
        precio_manual: prod.precio_manual,
        stock_vd: prod.stock_vd,
        stock_dist: prod.stock_dist,
        factor_landed: prod.factor_landed,
        origen: prod.origen,
        cant: n,
        precio: 0,
        precio_base: 0,
        precio_fijo: false,
        modo_verde: false,
        precio_verde: 0
      };
      this._preciarItem(item);
      this.carrito.items.push(item);
      if (n > stock) this.notif(`'${prod.desc}' supera el stock (${stock}). Se registrará como préstamo inter-empresa.`, 'warning');
    },

    // Una sola ruta de precios (v13.9): descuento manual > precio congelado > tier
    _preciarItem(it) {
      const dto = (this.empresa === 'directa' && this.carrito.descuento_manual > 0) ? this.carrito.descuento_manual : 0;
      if (dto > 0) {
        it.precio = Math.round(precioBaseItem(it) * (1 - dto / 100) * 100) / 100;
      } else if (it.precio_fijo) {
        it.precio = precioBaseItem(it);
      } else {
        it.precio = precioConTier(it.fob, this.carrito.tier || 'Publico', it);
        it.precio_base = it.precio;
      }
      it.precio_verde = bcvAVerde(it.precio, this.estadoTasas);
    },

    actualizarPreciosCarrito() {
      this.carrito.items.forEach(it => this._preciarItem(it));
    },
    actualizarVerdesCarrito() {
      this.carrito.items.forEach(it => { it.precio_verde = bcvAVerde(it.precio, this.estadoTasas); });
    },

    removerDelCarrito(index) {
      if (index >= 0 && index < this.carrito.items.length) this.carrito.items.splice(index, 1);
    },

    actualizarCantCarrito(index, cant) {
      const item = this.carrito.items[index];
      if (!item) return;
      const prod = this.productos.find(p => p.id === item.id);
      const stock = prod ? (this.empresa === 'directa' ? prod.stock_vd : prod.stock_dist) : 0;
      item.cant = Math.max(1, parseInt(cant) || 1);
      if (item.cant > stock) this.notif(`Cantidad (${item.cant}) supera el stock (${stock}). Préstamo inter-empresa.`, 'warning');
    },

    toggleModoVerdeItem(index) {
      if (!this._exigirGerente('modificar precios')) return;
      const it = this.carrito.items[index];
      if (!it) return;
      it.modo_verde = !it.modo_verde;
      it.precio_verde = bcvAVerde(it.precio, this.estadoTasas);
    },

    cambiarPrecioVerdeItem(index, valorVerde) {
      if (!this._exigirGerente('modificar precios')) return;
      const it = this.carrito.items[index];
      if (!it) return;
      const v = parseFloat(valorVerde) || 0;
      if (v <= 0) { this.notif('Precio inválido', 'error'); return; }
      const ant = it.precio;
      it.precio = verdeABcv(v, this.estadoTasas);
      it.precio_verde = v;
      it.precio_fijo = true;  // v13.23: no lo pisa un cambio de tier o cliente
      it.precio_base = it.precio;
      it.ajuste = { tipo: 'dolar', monto: v };   // sql/14: queda en la factura (Historial → Precios manuales)
      this.logBitacora('precio', `Precio de '${it.desc}' fijado en ${fmtUSD(v)} efectivo (${fmtUSD(ant)} → ${fmtUSD(it.precio)} BCV)`, true);
    },

    cambiarPrecioBcvItem(index, valorBcv) {
      if (!this._exigirGerente('modificar precios')) return;
      const it = this.carrito.items[index];
      if (!it) return;
      const v = parseFloat(valorBcv) || 0;
      if (v <= 0) { this.notif('Precio inválido: debe ser mayor a 0', 'error'); return; }
      const ant = it.precio;
      it.precio = Math.round(v * 100) / 100;
      it.precio_fijo = true;  // no lo pisa un cambio de tier o cliente
      it.precio_base = it.precio;
      it.precio_verde = bcvAVerde(it.precio, this.estadoTasas);
      it.ajuste = { tipo: 'bcv', monto: it.precio };   // sql/14
      this.logBitacora('precio', `Precio BCV de '${it.desc}' fijado en ${fmtUSD(it.precio)} (${fmtUSD(ant)} → ${fmtUSD(it.precio)})`, true);
    },

    // A-01: solo el gerente cambia el nivel de precio, en ambas empresas
    cambiarTier(nuevoTier) {
      if (!this._exigirGerente('cambiar el nivel de precio')) return;
      if (this.empresa === 'directa' && nuevoTier !== 'Publico') {
        this.notif('En Venta Directa siempre se cobra precio público. Usa el descuento manual.', 'warning');
        return;
      }
      this.carrito.tier = nuevoTier;
      this.actualizarPreciosCarrito();
    },

    aplicarDescuentoManual(pct, motivo) {
      if (!this._exigirGerente('aplicar descuentos manuales')) return;
      if (this.empresa !== 'directa') { this.notif('El descuento manual es solo para Venta Directa', 'error'); return; }
      const p = parseFloat(pct) || 0;
      if (p < 0 || p > 50) { this.notif('El descuento debe estar entre 0% y 50%', 'error'); return; }
      if (p > 0 && !(motivo || '').trim()) { this.notif('Indica el motivo del descuento', 'error'); return; }
      this.carrito.descuento_manual = p;
      this.carrito.descuento_motivo = p > 0 ? motivo.trim() : '';
      this.actualizarPreciosCarrito();
      if (p > 0) this.logBitacora('precio', `Descuento manual ${p}% a ${this.carrito.cliente_nombre || 'cliente'} — motivo: "${motivo}"`, true);
      this.notif(p > 0 ? `Descuento de ${p}% aplicado` : 'Descuento manual retirado', 'success');
    },

    seleccionarCliente(cli) {
      if (!cli) {
        this.carrito.cliente_id = null;
        this.carrito.cliente_nombre = '';
        return;
      }
      const esOtroCliente = this.carrito.cliente_id !== cli.id;
      this.carrito.cliente_id = cli.id;
      this.carrito.cliente_nombre = cli.nombre;
      if (this.empresa === 'directa') {
        // En Venta Directa SIEMPRE precio público; el descuento manual se reinicia
        this.carrito.tier = 'Publico';
        this.carrito.descuento_manual = 0;
        this.carrito.descuento_motivo = '';
      } else {
        this.carrito.tier = cli.nivel || 'Publico';
      }
      // El término habitual del cliente solo se propone al cambiar de cliente; no pisa
      // lo que el cajero ya eligió para este mismo cliente
      if (esOtroCliente) this.carrito.tipo_pago = cli.tipo === 'credito' ? 'credito' : 'contado';
      this.actualizarPreciosCarrito();
    },

    // ═══════════════ PAGOS (C-03) ═══════════════
    agregarPagoCarrito({ metodo, monto, ref = '' }) {
      const m = parseFloat(monto) || 0;
      if (m <= 0) { this.notif('Monto de pago inválido', 'error'); return false; }
      this.carrito.pagos.push({ metodo, moneda: monedaDeMetodo(metodo), monto: Math.round(m * 100) / 100, ref: (ref || '').trim() });
      return true;
    },
    removerPagoCarrito(idx) {
      if (idx >= 0 && idx < this.carrito.pagos.length) this.carrito.pagos.splice(idx, 1);
    },
    montoCompletarPago(idx) {
      return montoParaCompletar(this.carrito.pagos, idx, this.totales);
    },

    // v13.22 cobro redondo en efectivo (solo gerente)
    fijarCobrarVerde(valor) {
      if (!this._exigirGerente('ajustar el cobro en efectivo')) return;
      const n = parseFloat(valor);
      this.carrito.cobrar_verde = (Number.isFinite(n) && n > 0) ? Math.round(n * 100) / 100 : null;
    },
    redondearCobrarVerde() {
      if (!this._exigirGerente('ajustar el cobro en efectivo')) return;
      const objetivo = Math.round(this.totales.totalUsdBase);
      this.carrito.cobrar_verde = objetivo > 0 ? objetivo : null;
    },

    limpiarCarrito() {
      this.carrito = carritoVacio();
      this.dto_divisa = null; // v13.12: la siguiente factura vuelve a la brecha del día
    },

    // ═══════════════ EMISIÓN ═══════════════
    validarEmision() {
      const c = this.carrito;
      if (!this.supabaseConectado) return 'Sin conexión a la base de datos. No se permite facturar offline.';
      if (c.items.length === 0) return 'El carrito está vacío.';
      if (!c.cliente_id) return 'Selecciona un cliente registrado antes de emitir.';
      if (!this.tasasCargadas) return 'Faltan las tasas de cambio (BCV y paralelo).';
      if (!this.tasasConfirmadasHoy) return 'Las tasas no se han confirmado hoy. El gerente debe confirmarlas antes de facturar.';
      const sinCosto = c.items.filter(sinFob);
      if (sinCosto.length) return `${sinCosto.length} producto(s) sin costo FOB: ${sinCosto.map(i => i.cod_alt).join(', ')}`;
      const sinDesc = c.items.filter(it => !it.desc || !String(it.desc).trim());
      if (sinDesc.length) return `Hay ${sinDesc.length} renglón(es) sin descripción.`;
      if (c.descuento_manual > 0 && this.rol !== 'gerente') return 'Solo el gerente puede aplicar descuentos manuales.';
      const sinRef = c.pagos.filter(p => requiereReferencia(p.metodo) && !p.ref);
      if (sinRef.length) return `Falta la referencia del pago (${sinRef.map(p => p.metodo).join(', ')}).`;
      if (c.tipo_pago === 'contado' && this.faltaPorPagarUSD > 1) {
        return `Los pagos no cubren el total. Faltan ${fmtUSD(this.faltaPorPagarUSD)}.`;
      }
      return null;
    },

    async emitirFactura() {
      if (this.procesando) return { ok: false, error: 'Ya hay una emisión en curso' };
      const err = this.validarEmision();
      if (err) { this.notif('Emisión bloqueada: ' + err, 'error'); return { ok: false, error: err }; }

      const c = this.carrito;
      const cli = this.clientes.find(x => x.id === c.cliente_id);
      if (!cli) return { ok: false, error: 'El cliente no existe en la base de datos' };

      const descManual = (this.empresa === 'directa' && c.descuento_manual > 0)
        ? Math.round(c.items.reduce((a, it) => a + it.cant * (precioBaseItem(it) - it.precio), 0) * 100) / 100
        : 0;
      const r = resumenEmision({
        items: c.items, pagos: c.pagos, tipoPago: c.tipo_pago, estado: this.estadoTasas,
        descManual, motivoManual: descManual > 0 ? `Descuento manual ${c.descuento_manual}%: ${c.descuento_motivo}` : ''
      });
      const creditoPagado = c.tipo_pago === 'credito' && r.saldoIni <= 0.01;

      const factura = {
        empresa: this.empresa,
        cliente_id: cli.id,
        cliente_nombre: cli.nombre,
        // A-03: snapshot fiscal tal como estaba el cliente al emitir
        cliente_nombre_snap: cli.nombre || '',
        cliente_rif_snap: cli.rif || '',
        cliente_tel_snap: cli.tel || '',
        cliente_dir_snap: cli.direccion || '',
        subtotal_usd: Math.round(r.subtotal * 100) / 100,
        saldo_pendiente: r.saldoIni,
        estado: r.estadoFactura,
        // sql/10: un crédito pagado completo al emitir es contado (no "pagada" + "crédito")
        tipo_pago: creditoPagado ? 'contado' : c.tipo_pago,
        dias_credito: (c.tipo_pago === 'credito' && !creditoPagado) ? (parseInt(c.dias_credito) || 30) : 0,
        tasa_par: this.tasa_par,
        tasa_bcv: this.tasa_bcv,
        factor_bs: r.factorBs,
        descuento_manual: r.descuentoTotal,
        descuento_manual_pct: c.descuento_manual || 0,
        motivo_descuento: r.motivo,
        pidio_fiscal: !!c.pidio_fiscal,
        cobrar_verde: r.cobrarVerde,
        cotizacion_id: c.cotizacion_origen ? c.cotizacion_origen.id : null
      };
      // sql/14: cambio manual de cada renglón (precio escrito o descuento manual %)
      const dtoPct = (this.empresa === 'directa' && c.descuento_manual > 0) ? c.descuento_manual : 0;
      const ajusteDe = it => (it.ajuste ? it.ajuste : (dtoPct > 0 ? { tipo: 'descuento', monto: dtoPct } : null));
      const items = c.items.map(it => ({
        producto_id: it.id,
        cod_alt: it.cod_alt,
        descripcion: it.desc,
        cantidad: it.cant,
        fob_unitario: it.fob || 0,
        precio_unitario: it.precio,
        total_linea: Math.round(it.cant * it.precio * 100) / 100,
        tier: c.tier || 'Publico',
        factor_landed: factorLandedDe(it, this.productos),  // se congela (no se reescribe la utilidad)
        origen: origenDe(it, this.productos),
        ajuste_tipo: ajusteDe(it) ? ajusteDe(it).tipo : null,
        ajuste_monto: ajusteDe(it) ? ajusteDe(it).monto : null
      }));
      const pagos = pagosParaBD(c.pagos, this.estadoTasas, this.usuarioNombre);

      this.procesando = true;
      try {
        const res = await db.emitirFacturaBD(factura, items, pagos);
        if (!res.ok) {
          if (res.resultadoIncierto) {
            this.notif('⚠️ ' + res.error, 'warning');
            this.logBitacora('error', `Resultado de emisión no confirmado: ${res.error}`, true);
            return { ok: false, error: res.error, resultadoIncierto: true };
          }
          this.notif('❌ La factura NO se emitió: ' + res.error, 'error');
          this.logBitacora('error', `Emisión rechazada: ${res.error}`, true);
          return { ok: false, error: res.error };
        }
        const fac = db.mapFactura(res.data);
        fac.items = c.items.map(it => ({ ...it }));
        fac.pagos = pagos;
        this.todasFacturas.unshift(fac);
        if (c.cotizacion_origen) {
          const cot = this.presupuestos.find(p => p.id === c.cotizacion_origen.id);
          if (cot) cot.estado = 'convertida';
        }
        this.logBitacora('factura', `Emitió ${fac.num} a ${fac.cliente} — ${fmtUSD(fac.total)}`);
        this.facturaReciente = fac;
        this.modalFacturaActivo = true;
        const fiscal = c.pidio_fiscal;
        this.limpiarCarrito();
        await Promise.all([this.recargarProductos(c.items.map(i => i.id)), this.recargarClientes([cli.id])]);
        this.notif(`✓ Factura ${fac.num} emitida`, 'success');
        if (fiscal) setTimeout(() => this.notif('📋 Recordatorio: el cliente pidió factura fiscal', 'warning'), 2000);
        return { ok: true, factura: fac };
      } finally {
        this.procesando = false;
      }
    },

    // ═══════════════ ANULACIÓN ═══════════════
    async anularFactura(facturaId, motivo) {
      if (!this._exigirGerente('anular facturas')) return false;
      if (!this._exigirConexion('Anulación')) return false;
      if (!(motivo || '').trim()) { this.notif('El motivo es obligatorio', 'error'); return false; }
      const fac = this.todasFacturas.find(f => f.id === facturaId);
      if (!fac) { this.notif('Factura no encontrada', 'error'); return false; }
      this.procesando = true;
      try {
        const r = await db.anularFacturaBD(fac.id, motivo.trim());
        if (!r.ok) { this.notif('❌ No se anuló: ' + r.error, 'error'); return false; }
        const nueva = await db.cargarFactura(fac.id);
        if (nueva) Object.assign(fac, nueva);
        this.logBitacora('anulacion', `Anuló ${fac.num}. Motivo: "${motivo}"`, true);
        await Promise.all([this.recargarProductos(), this.recargarClientes()]);
        this.notif(`Factura ${fac.num} anulada y existencias devueltas`, 'warning');
        return true;
      } finally {
        this.procesando = false;
      }
    },

    // ═══════════════ COBROS CxC (C-04) ═══════════════
    async registrarCobro(facturaId, { montoIn, moneda, modo, metodo, ref }) {
      if (!this._exigirConexion('Cobro')) return { ok: false };
      if (this.procesando) return { ok: false, error: 'Ya hay un cobro en curso' };
      const fac = this.todasFacturas.find(f => f.id === facturaId);
      if (!fac) return { ok: false, error: 'Factura no encontrada' };
      if (requiereReferencia(metodo) && !(ref || '').trim()) return { ok: false, error: 'La referencia es obligatoria para ' + metodo };
      if (!this.tasasCargadas) return { ok: false, error: 'Faltan las tasas de cambio' };
      // Igual que al emitir: el servidor (sql/08) valora lo entregado con las tasas del día
      if (!this.tasasConfirmadasHoy) return { ok: false, error: 'Las tasas no se han confirmado hoy. El gerente debe confirmarlas antes de cobrar.' };

      const calc = calcularAbono({ f: fac, montoIn, moneda, modo, estado: this.estadoTasas });
      if (!calc.ok) return calc;
      const pago = {
        monto_usd: calc.entregado.verde,
        monto_bs: calc.entregado.bs,
        tasa_usada: calc.entregado.tasa,
        metodo,
        referencia: (ref || '').trim()
      };
      this.procesando = true;
      try {
        const r = await db.registrarAbonoBD(fac.id, calc.acreditaUSD, pago);
        if (!r.ok) return { ok: false, error: r.error };
        fac.saldo_pendiente = r.saldo_pendiente;
        fac.estado = r.estado;
        fac.estado_bd = r.estado;
        fac.abonado = Math.max(0, fac.total - r.saldo_pendiente);
        if (fac.cliente_id) await this.recargarClientes([fac.cliente_id]);
        this.logBitacora('cobro', `Abono ${fmtUSD(calc.acreditaUSD)} a ${fac.num} (${metodo}). Saldo: ${fmtUSD(r.saldo_pendiente)}`);
        return { ok: true, acreditaUSD: calc.acreditaUSD, saldo: r.saldo_pendiente };
      } finally {
        this.procesando = false;
      }
    },

    // ═══════════════ NOTA DE CRÉDITO (monolito v13.8 / v13.33, sql/09) ═══════════════
    // items: [{ cod_alt, cantidad, producto_id }]
    async emitirNotaCredito(fac, items, motivo, destino) {
      if (!this._exigirGerente('emitir notas de crédito')) return null;
      if (!this._exigirConexion('Nota de crédito')) return null;
      if (this.procesando) return null;
      this.procesando = true;
      try {
        const r = await db.emitirNotaCreditoBD(fac.id, items.map(i => ({ cod_alt: i.cod_alt, cantidad: i.cantidad })), motivo, destino);
        if (!r.ok) { this.notif('Error emitiendo la nota de crédito: ' + r.error, 'error'); return null; }
        fac.saldo_pendiente = r.saldo_pendiente;
        fac.abonado = Math.max(0, fac.total - r.saldo_pendiente);
        if (r.saldo_pendiente < 0.01) { fac.estado = 'pagada'; fac.estado_bd = 'pagada'; }
        await Promise.all([
          this.recargarProductos(items.map(i => i.producto_id).filter(Boolean)),
          fac.cliente_id ? this.recargarClientes([fac.cliente_id]) : null
        ]);
        this.logBitacora('anulacion', `Nota de crédito sobre ${fac.num} por ${fmtUSD(r.total)} (${r.unidades} unidades: ${r.detalle}) — ` +
          `${r.destino === 'efectivo' ? 'efectivo devuelto' : 'a favor del cliente'} — motivo: "${motivo}"`, true);
        this.notif(`Nota de crédito por ${fmtUSD(r.total)} emitida. Stock devuelto.`, 'success');
        return r;
      } finally {
        this.procesando = false;
      }
    },

    // ═══════════════ COTIZACIONES (A-10) ═══════════════
    async guardarPresupuesto({ cliente_id, cliente, items, tier }) {
      if (!this._exigirConexion('Guardar cotización')) return null;
      if (!items || !items.length) { this.notif('La cotización no tiene productos', 'error'); return null; }
      const r = await db.guardarCotizacionBD(
        { empresa: this.empresa, cliente_id: cliente_id || null, cliente_nombre: cliente || 'CLIENTE MOSTRADOR', tasa_bcv: this.tasa_bcv, tasa_par: this.tasa_par },
        items.map(it => ({
          producto_id: it.id, cod_alt: it.cod_alt, descripcion: it.desc, cantidad: it.cant,
          fob_unitario: it.fob || 0, precio_unitario: it.precio, tier: tier || 'Publico'
        }))
      );
      if (!r.ok) { this.notif('No se guardó la cotización: ' + r.error, 'error'); return null; }
      await this.recargarCotizaciones();
      this.logBitacora('presupuesto', `Cotización ${r.numero} para ${cliente || 'mostrador'} por ${fmtUSD(r.total)}`);
      this.notif(`Cotización ${r.numero} guardada (vigencia 45 días)`, 'success');
      return this.presupuestos.find(p => p.id === r.id) || null;
    },

    async rechazarPresupuesto(preOrId) {
      const pre = (preOrId && typeof preOrId === 'object' && preOrId.num)
        ? preOrId
        : this.presupuestos.find(x => x.id == preOrId || x.num === preOrId);
      const id = pre ? pre.id : preOrId;
      let r = { ok: false };
      try {
        r = await db.cambiarEstadoCotizacionBD(id, 'rechazada');
        if (!r.ok && id && db.supabase) {
          const { error: eUp } = await db.supabase.from('cotizaciones').update({ estado: 'rechazada' }).eq('id', id);
          if (!eUp) r = { ok: true };
        }
      } catch (e) {
        if (id && db.supabase) {
          const { error: eUp } = await db.supabase.from('cotizaciones').update({ estado: 'rechazada' }).eq('id', id);
          if (!eUp) r = { ok: true };
        }
      }
      if (pre) pre.estado = 'rechazada';
      const p = this.presupuestos.find(x => x.id == id || (pre && x.num === pre.num));
      if (p) p.estado = 'rechazada';
      // Forzar actualización reactiva en vistas que filtran este array
      this.presupuestos = [...this.presupuestos];
      return true;
    },

    // Carga la cotización al carrito con los precios COTIZADOS congelados.
    // Se marca 'convertida' solo cuando la factura se emite (en la BD).
    async convertirPresupuestoEnVenta(preOrId) {
      const pre = (preOrId && typeof preOrId === 'object' && preOrId.num)
        ? preOrId
        : this.presupuestos.find(p => p.id == preOrId || p.num === preOrId);
      if (!pre) {
        this.notif('No se encontró el presupuesto a convertir', 'error');
        return false;
      }
      // Normalizar nombre de empresa ('dist' o 'distribuidora' => 'distribuidora')
      const empNorm = e => ((e === 'dist' || e === 'distribuidora') ? 'distribuidora' : 'directa');
      const cotEmp = empNorm(pre.empresa);
      const actualEmp = empNorm(this.empresa);

      if (cotEmp !== actualEmp) {
        if (this.puedeCambiarEmpresa) {
          this.empresa = cotEmp;
          this.notif(`Cambiando a ${cotEmp === 'directa' ? 'Venta Directa' : 'Distribuidora'} para facturar cotización ${pre.num}`, 'info');
        } else {
          this.notif(`Esa cotización es de ${cotEmp === 'directa' ? 'Venta Directa' : 'Distribuidora'}. Tu perfil no opera en esa empresa.`, 'warning');
          return false;
        }
      }
      if (['convertida', 'rechazada'].includes(pre.estado)) {
        this.notif(`La cotización ya fue ${pre.estado}`, 'warning');
        return false;
      }

      let itemsList = (pre.items && pre.items.length) ? [...pre.items] : [];
      if (!itemsList.length && pre.id && db.supabase) {
        try {
          const { data: cits } = await db.supabase.from('cotizacion_items').select('*').eq('cotizacion_id', pre.id);
          if (cits && cits.length) {
            itemsList = cits.map(ci => ({
              id: ci.producto_id,
              producto_id: ci.producto_id,
              cod_alt: ci.cod_alt || '',
              desc: ci.descripcion || '',
              cant: ci.cantidad || 1,
              precio: parseFloat(ci.precio_unitario) || 0,
              fob: parseFloat(ci.fob_unitario) || 0,
              tier: ci.tier || 'Publico'
            }));
            pre.items = itemsList;
          }
        } catch (e) {
          console.warn('[ARJ] Error cargando items de cotización:', e);
        }
      }

      this.limpiarCarrito();

      // Cargar cliente (por ID o por nombre)
      const cli = (pre.cliente_id && this.clientes.find(c => c.id === pre.cliente_id)) ||
                  (pre.cliente && this.clientes.find(c => c.nombre && c.nombre.trim().toLowerCase() === pre.cliente.trim().toLowerCase()));
      if (cli) {
        this.seleccionarCliente(cli);
      } else if (pre.cliente) {
        this.carrito.cliente_id = pre.cliente_id || null;
        this.carrito.cliente_nombre = pre.cliente;
      }

      // Cargar items garantizando que ninguno se pierda (modelo monolito v13.17)
      const faltan = [];
      itemsList.forEach(it => {
        const codBuscado = (it.cod_alt || '').trim().toLowerCase();
        const prod = this.productos.find(p => (it.id && p.id === it.id) || (p.cod_alt && p.cod_alt.trim().toLowerCase() === codBuscado));
        const cant = Math.max(1, parseInt(it.cant) || 1);
        const precioUnit = parseFloat(it.precio) || 0;
        const fobUnit = parseFloat(it.fob) || (prod ? (parseFloat(prod.fob) || 0) : 0);

        if (prod) {
          this.agregarAlCarrito(prod, cant);
          const linea = this.carrito.items.find(x => x.id === prod.id || x.cod_alt === prod.cod_alt);
          if (linea) {
            linea.cant = cant;
            if (precioUnit > 0) {
              linea.precio_fijo = true;
              linea.precio_base = precioUnit;
              linea.precio = precioUnit;
              linea.precio_verde = bcvAVerde(precioUnit, this.estadoTasas);
            }
          }
        } else {
          // Producto cotizado que no está en el catálogo activo (se carga con stock 0)
          faltan.push(it.cod_alt || it.desc);
          this.carrito.items.push({
            id: it.id || null,
            producto_id: it.id || null,
            cod_alt: it.cod_alt || 'S/C',
            cod_orig: '',
            desc: it.desc || 'Producto cotizado',
            marca: '',
            fob: fobUnit,
            precio_manual: null,
            stock_vd: 0,
            stock_dist: 0,
            factor_landed: null,
            origen: null,
            cant,
            precio: precioUnit,
            precio_base: precioUnit,
            precio_fijo: true,
            modo_verde: false,
            precio_verde: bcvAVerde(precioUnit, this.estadoTasas)
          });
        }
      });

      this.carrito.cotizacion_origen = { id: pre.id, num: pre.num };
      this.modalPresupuestoActivo = false;
      this.presupuestoSeleccionado = null;
      this.vistaActiva = 'facturacion';

      if (faltan.length) {
        this.notif(`Cotización ${pre.num} cargada en Facturación. ⚠ ${faltan.length} producto(s) no están en catálogo activo.`, 'warning');
      } else {
        this.notif(`✓ Cotización ${pre.num} cargada en Facturación con sus precios cotizados`, 'success');
      }
      return true;
    },

    // ═══════════════ CLIENTES (C-02) ═══════════════
    async crearCliente(datos) {
      if (!this._exigirConexion('Crear cliente')) return null;
      // sql/10: el servidor no deja repetir un RIF; aquí se avisa antes de enviar
      const existe = clienteConRif(this.clientes, datos.rif);
      if (existe) {
        this.notif(`Ya existe un cliente con el RIF ${existe.rif}: ${existe.nombre}. Búscalo en la lista en vez de registrarlo otra vez.`, 'error');
        return null;
      }
      const r = await db.crearClienteBD(datos);
      if (!r.ok) { this.notif('❌ El cliente NO se guardó: ' + r.error, 'error'); return null; }
      this.clientes.unshift(r.cliente);
      this.clientes.sort((a, b) => a.nombre.localeCompare(b.nombre));
      this.logBitacora('cliente', `Registró cliente ${r.cliente.nombre}`);
      this.notif(`Cliente ${r.cliente.nombre} registrado`, 'success');
      return r.cliente;
    },

    async actualizarCliente(id, datos) {
      if (!this._exigirConexion('Actualizar cliente')) return false;
      const actual = this.clientes.find(c => c.id === id);
      const existe = clienteConRif(this.clientes, datos.rif, id);
      if (existe) {
        this.notif(`El RIF ${existe.rif} ya es de otro cliente: ${existe.nombre}.`, 'error');
        return false;
      }
      if (datos.nivel && actual && datos.nivel !== actual.nivel && this.rol !== 'gerente') {
        this.notif('Solo el gerente puede cambiar el nivel de precio de un cliente', 'error');
        return false;
      }
      const r = await db.actualizarClienteBD(id, datos);
      if (!r.ok) { this.notif('❌ No se actualizó: ' + r.error, 'error'); return false; }
      await this.recargarClientes([id]);
      this.logBitacora('cliente', `Actualizó cliente ${datos.nombre}`);
      this.notif('Cliente actualizado', 'success');
      return true;
    },

    async eliminarCliente(c) {
      if (!this._exigirConexion('Eliminar cliente')) return false;
      const saldo = (parseFloat(c.saldo_vd) || 0) + (parseFloat(c.saldo_dist) || 0);
      if (saldo > 0.01) {
        this.notif(`No se puede eliminar a "${c.nombre}" porque tiene saldo deudor pendiente (${fmtUSD(saldo)}). Debe liquidar su deuda primero.`, 'error');
        return false;
      }
      let veces = 0;
      try {
        veces = await db.contarFacturasCliente(c.id);
      } catch (e) {
        console.warn('[contarFacturasCliente]', e);
        veces = (this.todasFacturas || []).filter(f => f.cliente_id === c.id).length;
      }
      const definitivo = veces === 0;
      const pregunta = definitivo
        ? `¿Eliminar DEFINITIVAMENTE al cliente "${c.nombre}"?\n\nEste cliente nunca ha tenido facturas registradas. Esta acción borrará su registro.`
        : `El cliente "${c.nombre}" tiene ${veces} factura(s) registrada(s).\n\nNo se puede borrar por completo para preservar el histórico contable y fiscal.\n\n¿Deseas DESACTIVARLO? Desaparecerá de la lista y búsquedas, pero su histórico se conservará.`;

      if (!await this.confirmar({ titulo: definitivo ? 'Eliminar cliente' : 'Desactivar cliente', mensaje: pregunta, ok: definitivo ? 'Eliminar' : 'Desactivar', tono: 'rojo' })) return false;

      const r = await db.eliminarClienteBD(c.id, definitivo);
      if (!r.ok) {
        this.notif((definitivo ? 'Error al eliminar' : 'Error al desactivar') + ' en la base de datos: ' + r.error, 'error');
        return false;
      }
      this.clientes = this.clientes.filter(x => x.id !== c.id);
      if (this.carrito.cliente_id === c.id) {
        this.limpiarCliente();
      }
      if (r.accion === 'eliminado') {
        this.logBitacora('cliente', `Eliminó cliente ${c.nombre} (borrado definitivo, sin facturas)`, true);
        this.notif(`✓ Cliente ${c.nombre} eliminado`, 'success');
      } else {
        this.logBitacora('cliente', `Desactivó cliente ${c.nombre} (${veces} facturas conservadas)`, true);
        this.notif(`✓ Cliente ${c.nombre} desactivado (histórico conservado)`, 'success');
      }
      return true;
    },

    // ═══════════════ INVENTARIO (C-01) ═══════════════
    // `bitacora`: { texto, critico } con el mensaje del monolito; si no viene, uno genérico
    async guardarProducto(datos, bitacora) {
      if (!this._exigirGerente('editar productos')) return false;
      if (!this._exigirConexion('Guardar producto')) return false;
      // Al editar se manda también el stock que se vio al abrir: el servidor solo lo
      // cambia si el gerente lo modificó y nadie lo movió mientras tanto
      const original = datos.id ? this.productos.find(p => p.id === datos.id) : null;
      const fila = {
        id: datos.id || null, cod_alt: datos.cod_alt, cod_orig: datos.cod_orig, cod_barras: datos.cod_barras,
        descripcion: datos.desc, marca: datos.marca, fob: datos.fob, stock_vd: datos.stock_vd, stock_dist: datos.stock_dist,
        stock_vd_original: datos.stock_vd_original ?? (original ? original.stock_vd : null),
        stock_dist_original: datos.stock_dist_original ?? (original ? original.stock_dist : null),
        marca_modelo: datos.marca_modelo, sistema: datos.sistema, precio_manual: datos.precio_manual || null,
        origen: datos.origen, factor_landed: datos.factor_landed, proveedor: datos.proveedor
      };
      // Fotos (sql/09): solo se mandan si la pantalla las trae, para no borrarlas
      if (datos.imagen_url !== undefined) fila.imagen_url = datos.imagen_url || '';
      const r = await db.guardarProductoBD(fila);
      if (!r.ok) { this.notif('⚠ No se guardó en la base de datos: ' + r.error, 'error'); return false; }
      await (datos.id ? this.recargarProductos([datos.id]) : this.recargarProductos());
      if (bitacora) this.logBitacora('inventario', bitacora.texto, !!bitacora.critico);
      else this.logBitacora('inventario', `${datos.id ? 'Editó' : 'Creó'} producto ${datos.cod_alt}`, true);
      this.notif('Producto guardado. Los vendedores ven los cambios inmediatamente.', 'success');
      return true;
    },

    // Sube las fotos nuevas (máx. 3 por producto) y devuelve la lista final de URLs
    async subirFotosProducto(prod, actuales, archivos) {
      const lista = [...actuales];
      const espacio = MAX_FOTOS - lista.length;
      const aSubir = Array.from(archivos || []).slice(0, Math.max(0, espacio));
      if ((archivos || []).length > espacio) this.notif('Máximo 3 fotos por producto. Se subirán ' + aSubir.length, 'warning');
      if (aSubir.length) this.notif('Subiendo ' + aSubir.length + ' foto(s)...', 'warning');
      for (const f of aSubir) {
        try {
          const img = await comprimirImagen(f, 1280, 0.85);
          lista.push(await db.subirFotoProductoBD(img, nombreFoto(prod)));
        } catch (e) {
          console.error('[foto]', e);
          this.notif('No se pudo subir la foto: ' + (e.message || e), 'error');
        }
      }
      return lista;
    },

    async crearSistema(nombre) {
      if (!this._exigirGerente('crear sistemas')) return false;
      if (!this._exigirConexion('Crear sistema')) return false;
      const r = await db.crearSistemaBD(nombre);
      if (!r.ok) { this.notif('No se pudo guardar el sistema: ' + r.error, 'error'); return false; }
      this.sistemas = [...this.sistemas, r.nombre];
      this.logBitacora('inventario', `Agregó nuevo sistema "${r.nombre}" a la lista`, false);
      this.notif(`Sistema "${r.nombre}" guardado.`, 'success');
      return r.nombre;
    },

    // Monolito eliminarProducto: nunca facturado = borrado real; facturado = desactivado
    async eliminarProducto(p) {
      if (!this._exigirGerente('eliminar productos')) return false;
      if (!this._exigirConexion('Eliminar producto')) return false;
      let veces;
      try {
        veces = await db.contarFacturasProducto(p.id);
      } catch (e) {
        console.error('[eliminarProducto]', e);
        this.notif('No se pudo verificar en la base de datos. Intenta de nuevo.', 'error');
        return false;
      }
      const definitivo = veces === 0;
      const pregunta = definitivo
        ? `¿Eliminar DEFINITIVAMENTE el producto "${p.desc}" (${p.cod_alt})?\n\nEste producto nunca ha sido facturado. Esta acción no se puede deshacer.`
        : `El producto "${p.desc}" (${p.cod_alt}) aparece en ${veces} factura(s).\n\nNo se puede borrar sin dañar el histórico fiscal.\n\n¿Deseas DESACTIVARLO? Desaparecerá de la lista pero el histórico se conserva.`;
      if (!await this.confirmar({ titulo: definitivo ? 'Eliminar producto' : 'Desactivar producto', mensaje: pregunta, ok: definitivo ? 'Eliminar' : 'Desactivar', tono: 'rojo' })) return false;
      const r = await db.eliminarProductoBD(p.id, definitivo);
      if (!r.ok) { this.notif((definitivo ? 'Error al eliminar' : 'Error al desactivar') + ' en la base de datos: ' + r.error, 'error'); return false; }
      this.productos = this.productos.filter(x => x.id !== p.id);
      if (r.accion === 'eliminado') {
        this.logBitacora('inventario', `Eliminó producto ${p.cod_alt} - ${p.desc} (borrado definitivo, sin facturas)`, true);
        this.notif('✓ Producto eliminado', 'success');
      } else {
        this.logBitacora('inventario', `Desactivó producto ${p.cod_alt} - ${p.desc} (estaba en ${r.veces} factura(s))`, true);
        this.notif('✓ Producto desactivado (histórico conservado)', 'success');
      }
      return true;
    },

    async desactivarProducto(prod) {
      if (!this._exigirGerente('dar de baja productos')) return false;
      if (!this._exigirConexion('Baja de producto')) return false;
      const r = await db.desactivarProductoBD(prod.id);
      if (!r.ok) { this.notif('No se dio de baja: ' + r.error, 'error'); return false; }
      await this.recargarProductos();
      this.logBitacora('producto', `Dio de baja ${prod.cod_alt} (${prod.desc})`, true);
      this.notif(`${prod.cod_alt} dado de baja`, 'success');
      return true;
    },

    // items: [{ producto_id, cantidad }]
    async ejecutarTraspaso(items, referencia) {
      if (!this._exigirGerente('hacer traspasos')) return null;
      if (!this._exigirConexion('Traspaso')) return null;
      const r = await db.aplicarTraspasoBD(items, referencia);
      if (!r.ok) { this.notif('❌ Traspaso NO aplicado: ' + r.error, 'error'); return null; }
      await this.recargarProductos(items.map(i => i.producto_id));
      this._kardex('traspaso', `Nota ${r.numero}: ${r.renglones} renglón(es), ${r.unidades} ud Dist → VD`, r.unidades);
      this.logBitacora('traspaso', `Traspaso ${r.numero}: ${r.unidades} ud (${r.renglones} renglones) Dist → VD`, true);
      this.notif(`Traspaso aplicado · Nota ${r.numero}`, 'success');
      return r;
    },

    async aplicarRecepcion(args) {
      if (!this._exigirGerente('registrar recepciones y conteos')) return null;
      if (!this._exigirConexion('Recepción')) return null;
      const r = await db.aplicarRecepcionBD(args);
      if (!r.ok) { this.notif('❌ NO se aplicó: ' + r.error, 'error'); return null; }
      await this.recargarProductos((args.items || []).map(i => i.producto_id));
      this._kardex(args.tipo === 'conteo' ? 'ajuste' : 'entrada', `${r.numero}${args.referencia ? ' — ' + args.referencia : ''}`, r.unidades);
      this.logBitacora('inventario', `${args.tipo === 'conteo' ? 'Conteo físico' : 'Recepción'} ${r.numero}: ${r.renglones} productos, ${r.unidades} ud` +
        (r.sellados ? ` · ${r.sellados} sellados` : '') + (r.conflictos && r.conflictos.length ? ` · ${r.conflictos.length} en conflicto de embarque` : ''), true);
      return r;
    },

    // Ajuste puntual de stock = conteo físico de un producto
    // Ajuste relativo: el servidor suma/resta sobre el stock ACTUAL de la BD, así no
    // se pierden ventas hechas desde otra caja mientras esta pantalla estaba abierta
    async ajustarStock(prod, tipo, cant, motivo) {
      const delta = tipo === 'entrada' ? cant : -cant;
      return this.aplicarRecepcion({
        tipo: 'conteo', destino: this.empresa === 'directa' ? 'directa' : 'dist', embarqueId: null,
        referencia: 'Ajuste manual: ' + motivo, items: [{ producto_id: prod.id, delta }], noContados: []
      });
    },

    async guardarEmbarque(datos) {
      if (!this._exigirGerente('gestionar embarques')) return false;
      if (!this._exigirConexion('Guardar embarque')) return false;
      const r = await db.guardarEmbarqueBD(datos);
      if (!r.ok) { this.notif('No se guardó el embarque: ' + r.error, 'error'); return false; }
      await this.recargarEmbarques();
      this.logBitacora('inventario', `${datos.id ? 'Editó' : 'Creó'} embarque ${r.data.codigo} — factor ${Number(r.data.factor).toFixed(4)}`, true);
      this.notif(`Embarque ${r.data.codigo} guardado (factor ${Number(r.data.factor).toFixed(4)})`, 'success');
      return true;
    },

    // Devuelve la compra guardada (para seguir con ella) o null
    async guardarCompraNacional(datos) {
      if (!this._exigirGerente('gestionar compras nacionales')) return null;
      if (!this._exigirConexion('Guardar compra nacional')) return null;
      const r = await db.guardarCompraNacionalBD(datos);
      if (!r.ok) { this.notif('No se guardó la compra: ' + r.error, 'error'); return null; }
      // La fila guardada viene en la respuesta: no hace falta volver a bajar la tabla
      const i = this.embarques.findIndex(e => e.id === r.data.id);
      if (i >= 0) this.embarques.splice(i, 1, r.data);
      else this.embarques.unshift(r.data);
      this.logBitacora('inventario', `${datos.id ? 'Editó' : 'Creó'} compra nacional ${r.data.codigo} — factor ${Number(r.data.factor).toFixed(4)}`, true);
      this.notif(`Compra ${r.data.codigo} guardada (factor ${Number(r.data.factor).toFixed(4)})`, 'success');
      return r.data;
    },

    // Lleva el factor de un embarque o compra a sus productos, previa confirmación.
    // Solo recarga los productos que cambiaron.
    async recalcularEmbarque(emb) {
      if (!this._exigirGerente('recalcular costos')) return false;
      const fNuevo = parseFloat(emb.factor) || 0;
      if (fNuevo <= 0) { this.notif('Esa compra no tiene factor válido', 'error'); return false; }
      const sellados = this.productos.filter(p => p.embarque_id === emb.id);
      if (!sellados.length) { this.notif('Todavía no hay productos con el costo de ' + emb.codigo, 'error'); return false; }
      const desfasados = sellados.filter(p => Math.abs((parseFloat(p.factor_landed) || 0) - fNuevo) > 0.000001);
      if (!desfasados.length) { this.notif('Ya están todos al día con factor ' + fNuevo.toFixed(4), 'success'); return false; }
      const fViejo = parseFloat(desfasados[0].factor_landed) || 0;
      const ej = desfasados.find(p => (parseFloat(p.fob) || 0) > 0);
      const lineaEj = ej ? `\nEjemplo — ${ej.cod_alt}: costo ${fmtUSD((parseFloat(ej.fob) || 0) * fViejo)} → ${fmtUSD((parseFloat(ej.fob) || 0) * fNuevo)}` : '';
      if (!await this.confirmar({ titulo: 'Recalcular costos', ok: 'Recalcular', tono: 'oro', mensaje:
        `Recalcular ${desfasados.length} producto(s) de ${emb.codigo}.\n\n`
        + `Factor: ${fViejo.toFixed(4)} → ${fNuevo.toFixed(4)}  (${fNuevo > fViejo ? 'SUBE' : 'BAJA'} el costo)${lineaEj}\n\n`
        + 'Las facturas ya emitidas NO cambian: guardan su propio costo.\n'
        + 'Los precios de venta NO se tocan: solo el costo, o sea el margen.' })) return false;
      const r = await db.recalcularEmbarqueBD(emb.id);
      if (!r.ok) { this.notif('No se recalculó: ' + r.error, 'error'); return false; }
      await this.recargarProductos(desfasados.map(p => p.id));
      this.logBitacora('inventario', `Recalculó ${r.actualizados} producto(s) de ${emb.codigo} a factor ${Number(r.factor).toFixed(4)}`, true);
      this.notif(`${r.actualizados} producto(s) recalculados`, 'success');
      return true;
    },

    _kardex(tipo, motivo, cant) {
      this.movimientos.unshift({
        id: Date.now() + Math.random(),
        fecha: new Date().toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' }),
        tipo, producto: '', cod_alt: '', cant, empresa: this.empresa, motivo, usuario: this.usuarioNombre
      });
    },

    // ═══════════════ CONFIGURACIÓN (A-07, A-08) ═══════════════
    async actualizarConfiguracion(campos, descripcion) {
      if (!this._exigirGerente('cambiar la configuración')) return false;
      if (!this._exigirConexion('Guardar configuración')) return false;
      const r = await db.actualizarConfiguracionBD(campos);
      if (!r.ok) { this.notif('No se guardó: ' + r.error, 'error'); return false; }
      await this.recargarConfiguracion();
      if (descripcion) this.logBitacora('config', descripcion, true);
      return true;
    },

    costosFijosDe(periodo) {
      const cfg = this.configuracion;
      if (!cfg) return 0;
      const h = cfg.costos_fijos_hist || {};
      if (h[periodo] != null) return parseFloat(h[periodo]) || 0;
      // Hereda el último período anterior registrado; si no hay, el valor base
      const anteriores = Object.keys(h).filter(k => k < periodo).sort();
      return anteriores.length ? (parseFloat(h[anteriores[anteriores.length - 1]]) || 0) : (cfg.costos_fijos_mes || 0);
    },
    periodoActual() { return periodoDe(new Date()); },

    // ═══════════════ TURNOS DE CAJA (M-07) ═══════════════
    abrirTurno(inicialUSD, inicialBs) {
      if (this.turnoActual) { this.notif('Ya tienes un turno abierto', 'warning'); return; }
      const t = {
        id: Date.now(),
        usuario_id: this.perfil.id,
        cajero: this.usuarioNombre,
        empresa: this.empresa,
        apertura_iso: new Date().toISOString(),
        fecha_apertura: new Date().toLocaleString('es-VE'),
        fecha_cierre: null,
        inicial_usd: parseFloat(inicialUSD) || 0,
        inicial_bs: parseFloat(inicialBs) || 0,
        estado: 'abierto'
      };
      this.turnos.unshift(t);
      this.logBitacora('caja', `Abrió turno con ${fmtUSD(t.inicial_usd)} + Bs.${t.inicial_bs}`);
      this.notif('Turno de caja abierto', 'success');
    },

    // Efectivo cobrado por este usuario desde la apertura (de la BD)
    async esperadoTurno() {
      const t = this.turnoActual;
      if (!t) return null;
      const pagos = await db.cargarPagosDesde(t.apertura_iso, this.usuarioNombre);
      let usd = 0, bs = 0;
      pagos.forEach(p => {
        if (/^efectivo usd$/i.test(p.metodo || '')) usd += parseFloat(p.monto_usd) || 0;
        else if (/^efectivo bs/i.test(p.metodo || '')) bs += parseFloat(p.monto_bs) || 0;
      });
      return {
        ventas_usd: Math.round(usd * 100) / 100,
        ventas_bs: Math.round(bs * 100) / 100,
        esperado_usd: Math.round((t.inicial_usd + usd) * 100) / 100,
        esperado_bs: Math.round((t.inicial_bs + bs) * 100) / 100
      };
    },

    cerrarTurno(arqueoUSD, arqueoBs, notas, esperado) {
      const t = this.turnoActual;
      if (!t) return null;
      const realUsd = parseFloat(arqueoUSD) || 0;
      const realBs = parseFloat(arqueoBs) || 0;
      const difUsd = realUsd - (esperado ? esperado.esperado_usd : t.inicial_usd);
      const difBs = realBs - (esperado ? esperado.esperado_bs : t.inicial_bs);
      const dif = difUsd + (this.tasa_bcv > 0 ? difBs / this.tasa_bcv : 0);
      Object.assign(t, {
        fecha_cierre: new Date().toLocaleString('es-VE'),
        arqueo_usd: realUsd, arqueo_bs: realBs, notas_cierre: notas || '',
        ventas_usd: esperado ? esperado.ventas_usd : 0, ventas_bs: esperado ? esperado.ventas_bs : 0,
        esperado_usd: esperado ? esperado.esperado_usd : t.inicial_usd, esperado_bs: esperado ? esperado.esperado_bs : t.inicial_bs,
        diferencia_usd: Math.round(dif * 100) / 100,
        estado: Math.abs(dif) < 0.5 ? 'cerrado' : 'cerrado_dif'
      });
      this.logBitacora('caja', `Cerró turno — diferencia ${fmtUSD(dif)} ${Math.abs(dif) < 0.5 ? '(cuadró)' : '(¡con diferencia!)'}`, Math.abs(dif) >= 0.5);
      this.notif(Math.abs(dif) < 0.5 ? 'Turno cerrado: ¡cuadró!' : `Turno cerrado con diferencia de ${fmtUSD(dif)}`, Math.abs(dif) < 0.5 ? 'success' : 'warning');
      return t;
    }
  }
});
