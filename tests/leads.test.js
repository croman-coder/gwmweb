import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createLead, nextAdvisor, validate, handle, resetState, normalizePhone, parseSucursal } from '../api/lead.js';

const ASUNCION = [43,79,113,117,119,123,125,127,44489,44493];
const CDE = [121,42415,42413];
const env = { BITRIX_WEBHOOK_URL: 'https://bitrix.test/rest/19/test/' };
const log = { log() {}, error() {} };
const good = (overrides = {}) => ({ nombre: 'Prueba Técnica', telefono: '0981123456', ciudad: 'Asunción', tipo: 'testdrive', slug: 'ora-5-ev', modelo: 'Ora 5 EV', requestId: randomUUID(), ...overrides });

export function bitrixFalso({ activos = [...ASUNCION,...CDE], historial = [] } = {}) {
  const llamadas = [], leads = [];
  const fetch = async (url, init) => {
    const metodo = new URL(url).pathname.split('/').pop().replace('.json','');
    const datos = JSON.parse(init.body);
    llamadas.push({ metodo, datos });
    let result;
    if (metodo === 'user.get') result = activos.filter(id => datos.filter.ID.includes(id)).map(id => ({ ID: String(id) }));
    else if (metodo === 'crm.lead.list') {
      if (datos.filter.ID === 0) result = [];
      else if (datos.filter.ORIGIN_ID) result = leads.filter(l => l.ORIGIN_ID === datos.filter.ORIGIN_ID).map(l => ({ ID: l.ID }));
      else result = [...leads,...historial].filter(l => l.SOURCE_ID === datos.filter.SOURCE_ID).slice().reverse();
    } else if (metodo === 'crm.lead.add') {
      result = leads.length + 1000;
      leads.push({ ID: result, ...datos.fields });
    } else throw new Error('Método no esperado');
    return new Response(JSON.stringify({ result }), { status: 200 });
  };
  return { fetch, leads, llamadas, sleep: async () => {}, log };
}

beforeEach(resetState);

for (const [ciudad,pool] of [['Asunción',ASUNCION],['San Lorenzo',ASUNCION],['Ciudad del Este',CDE]]) {
  test(`${ciudad} crea el prospecto en el pool de asesores GWM correspondiente`, async () => {
    const bx = bitrixFalso();
    await createLead(good({ ciudad, ASSIGNED_BY_ID: 19, sucursal: ciudad === 'Ciudad del Este' ? 'asuncion' : 'cde', brand: 'JETOUR' }), env, bx);
    assert.equal(bx.leads.length, 1);
    assert.ok(pool.includes(bx.leads[0].ASSIGNED_BY_ID));
    assert.equal(bx.leads[0].SOURCE_ID, 'WEB_SR_GWM');
    assert.equal(bx.leads[0].UF_CRM_1775591500778, 297);
    assert.equal(bx.leads[0].ADDRESS_CITY, ciudad);
    assert.notEqual(bx.leads[0].ASSIGNED_BY_ID, 19);
  });
}

test('la cola usa el historial WEB_SR_GWM y asigna al que hace más tiempo no recibe', async () => {
  const bx = bitrixFalso({ historial: ASUNCION.map((id,i) => ({ ID:i+1, ASSIGNED_BY_ID:id, SOURCE_ID:'WEB_SR_GWM' })) });
  const asesor = await nextAdvisor(env, bx, 'asuncion');
  assert.equal(asesor.id, ASUNCION[0]);
  assert.equal(bx.llamadas.find(x => x.metodo === 'crm.lead.list').datos.filter.SOURCE_ID, 'WEB_SR_GWM');
});

test('no entrega un lead a un asesor inactivo', async () => {
  const bx = bitrixFalso({ activos: [79,121] });
  assert.equal((await nextAdvisor(env, bx, 'asuncion')).id, 79);
  assert.equal((await nextAdvisor(env, bx, 'cde')).id, 121);
});

test('usa las reservas de GWM o CDE si el pool está vacío', async () => {
  const bx = bitrixFalso({ activos: [] });
  assert.equal((await nextAdvisor(env, bx, 'asuncion')).id, 45);
  assert.equal((await nextAdvisor(env, bx, 'cde')).id, 21707);
});

test('dos solicitudes simultáneas respetan el reparto y no eligen al mismo asesor', async () => {
  const bx = bitrixFalso();
  await Promise.all([createLead(good(),env,bx),createLead(good(),env,bx)]);
  assert.equal(bx.leads.length, 2);
  assert.notEqual(bx.leads[0].ASSIGNED_BY_ID, bx.leads[1].ASSIGNED_BY_ID);
});

test('un reintento tras perder la respuesta no duplica el prospecto', async () => {
  const bx = bitrixFalso(), cuerpo = good();
  await Promise.all([createLead(cuerpo,env,bx),createLead(cuerpo,env,bx)]);
  resetState(); // también se detecta después de reiniciar la instancia
  await createLead(cuerpo,env,bx);
  assert.equal(bx.leads.length, 1);
});

test('conserva modelo, versión, fecha, comentarios y campaña en el CRM', async () => {
  const bx = bitrixFalso();
  await createLead(good({ version:'Quiero asesoramiento', fecha:'2026-10-20', comentarios:'Prefiero la tarde', email:'qa@example.com', pagina:'/modelos/ora-5-ev', campana:{utm_source:'google',utm_campaign:'ora5'} }),env,bx);
  const lead = bx.leads[0];
  for (const dato of ['Ora 5 EV','Quiero asesoramiento','2026-10-20','Prefiero la tarde','/modelos/ora-5-ev']) assert.ok(lead.COMMENTS.includes(dato),dato);
  assert.equal(lead.UTM_SOURCE,'google');
  assert.equal(lead.UTM_CAMPAIGN,'ora5');
  assert.equal(lead.PHONE[0].VALUE,'+595981123456');
  assert.equal(lead.EMAIL[0].VALUE,'qa@example.com');
});

test('cotización omite la fecha preferida de test drive', () => {
  assert.equal(validate(good({ tipo:'cotizacion', fecha:'2026-10-20' })).fecha,'');
});

test('rechaza ciudad, modelo y tipo desconocidos antes de contactar Bitrix', async () => {
  for (const invalido of [{ciudad:''},{ciudad:'no existe'},{slug:'otra-marca'},{tipo:'agendamiento'},{requestId:'incorrecto'}]) {
    const bx=bitrixFalso();
    await assert.rejects(createLead(good(invalido),env,bx),/Datos inválidos/);
    assert.equal(bx.llamadas.length,0);
  }
});

test('el honeypot no crea un prospecto', async () => {
  const bx=bitrixFalso();
  await createLead(good({website:'robot.test'}),env,bx);
  assert.equal(bx.leads.length,0);
});

test('no confirma recepción cuando Bitrix rechaza el alta', async () => {
  const bx=bitrixFalso();
  const fake=async(url,init)=>url.includes('crm.lead.add') ? new Response(JSON.stringify({error:'ERROR_CORE'}),{status:200}) : bx.fetch(url,init);
  const res=await handle(peticion(good()),env,{...bx,fetch:fake});
  assert.equal(res.status,502);
  assert.equal((await res.json()).ok,false);
});

test('no repite el alta automáticamente si la conexión pierde la respuesta', async () => {
  const bx=bitrixFalso();
  let altas=0;
  const fake=async(url,init)=> {
    if(url.includes('crm.lead.add')) { altas++; throw new Error('Respuesta perdida'); }
    return bx.fetch(url,init);
  };
  const res=await handle(peticion(good()),env,{...bx,fetch:fake});
  assert.equal(res.status,502);
  assert.equal(altas,1);
});

function peticion(body,headers={}) {
  return new Request('http://gwmweb.santarosa.lat/api/lead',{method:'POST',headers:{'content-type':'application/json','origin':'https://gwmweb.santarosa.lat','x-real-ip':'127.0.0.1',...headers},body:JSON.stringify(body)});
}

test('el endpoint rechaza origen ajeno y POST de texto sin tocar el CRM', async () => {
  const bx=bitrixFalso();
  assert.equal((await handle(peticion(good(),{origin:'https://otro.test'}),env,bx)).status,403);
  assert.equal((await handle(peticion(good(),{'content-type':'text/plain'}),env,bx)).status,415);
  assert.equal(bx.llamadas.length,0);
});

test('la salud comprueba Bitrix con una lectura y nunca expone el webhook', async () => {
  const bx=bitrixFalso();
  const res=await handle(new Request('http://localhost/api/lead?check=1'),env,bx);
  const cuerpo=await res.text();
  assert.deepEqual(JSON.parse(cuerpo),{ok:true,configured:true,bitrix:'ok'});
  assert.ok(!cuerpo.includes(env.BITRIX_WEBHOOK_URL));
  assert.ok(bx.llamadas.every(x=>!x.metodo.endsWith('.add')));
});

test('normaliza teléfonos de Paraguay sin duplicar el cero nacional', () => {
  for (const numero of ['0981 123 456','981123456','+595 0981 123 456','00595 981 123 456']) assert.equal(normalizePhone(numero),'+595981123456');
});

/* ---- chat de marcas (chat.santarosa.lat) ---- */

// Exactamente lo que manda el chat (src/lib/prospectos.ts de CHAT MARCAS): de servidor a servidor, sin Origin, tipo, slug ni ciudad.
const delChat = (overrides = {}) => ({ nombre: 'Cliente del Chat', telefono: '0981 555 444', sucursal: 'los-arboles', modelo: 'Haval H6 GT PHEV', origen: 'chat', comentario: 'Preguntó por el H6 GT y la financiación', ...overrides });
const pedidoDelChat = (body) => new Request('https://www.gwm.com.py/api/lead', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.7', 'x-forwarded-host': 'www.gwm.com.py' }, body: JSON.stringify(body) });

test('un prospecto del chat entra a Bitrix y solo él recibe el leadId (número)', async () => {
  const bx = bitrixFalso();
  const res = await handle(pedidoDelChat(delChat()), env, bx);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, leadId: 1000 });
  const lead = bx.leads[0];
  assert.ok(ASUNCION.includes(lead.ASSIGNED_BY_ID));
  assert.equal(lead.SOURCE_ID, 'WEB_SR_GWM'); // misma cola de reparto que el formulario
  assert.equal(lead.UF_CRM_1775591500778, 297);
  assert.equal(lead.ADDRESS_CITY, 'Asunción');
  assert.equal(lead.TITLE, 'Cliente del Chat - H6 GT PHEV - Consulta - GWM Web Santa Rosa');
  assert.match(lead.SOURCE_DESCRIPTION, /^www\.gwm\.com\.py · Consulta · chat$/);
  assert.match(lead.COMMENTS, /Solicitud: Consulta\nSucursal elegida: Asunción \(en el chat: los-arboles\)\nModelo: H6 GT PHEV\nCiudad de atención: Asunción\nEnviado desde: chat\nMensaje: Preguntó por el H6 GT y la financiación\n/);
  assert.match(lead.ORIGIN_ID, /^[a-f0-9-]{36}$/); // identificador de envío propio, aunque el chat no lo mande
  assert.equal(lead.PHONE[0].VALUE, '+595981555444');
  // El formulario del sitio, en cambio, nunca recibe el número del prospecto.
  const form = await handle(peticion(good()), env, bx);
  assert.deepEqual(await form.json(), { ok: true });
});

test('«origen: chat» se reconoce sin importar mayúsculas ni espacios; otro origen es el formulario', () => {
  for (const origen of ['chat', 'CHAT', ' Chat ']) assert.equal(validate(delChat({ origen })).canal, 'chat');
  for (const origen of ['facebook', 'chatbot', '']) assert.equal(validate(good({ origen })).canal, null);
  // Un pedido que no es del chat sigue necesitando todo lo del formulario.
  assert.throws(() => validate(delChat({ origen: 'web' })), /Datos inválidos: tipo, modelo, ciudad, identificador/);
});

test('la sucursal del chat elige el equipo: Ciudad del Este el suyo y todo lo demás (también lo desconocido) el de Asunción', async () => {
  for (const [sucursal, pool, ciudad] of [
    ['cde', CDE, 'Ciudad del Este'], ['CDE', CDE, 'Ciudad del Este'], ['cde-centro', CDE, 'Ciudad del Este'],
    ['espana', ASUNCION, 'Asunción'], ['los-arboles', ASUNCION, 'Asunción'], ['asuncion', ASUNCION, 'Asunción'],
    ['shopping-san-lorenzo', ASUNCION, 'San Lorenzo'], ['san-lorenzo', ASUNCION, 'San Lorenzo'],
    ['otras', ASUNCION, undefined], ['', ASUNCION, undefined], ['no-existe', ASUNCION, 'Asunción'],
  ]) {
    resetState();
    const bx = bitrixFalso();
    await createLead(delChat({ sucursal }), env, bx);
    assert.ok(pool.includes(bx.leads[0].ASSIGNED_BY_ID), sucursal);
    assert.equal(bx.leads[0].ADDRESS_CITY, ciudad, sucursal);
  }
  assert.equal(parseSucursal('cde-'), 'asuncion'); // solo «cde-…» con forma de clave
  assert.equal(parseSucursal('xcde-lago'), 'asuncion');
  const otras = bitrixFalso();
  await createLead(delChat({ sucursal: 'otras' }), env, otras);
  assert.match(otras.leads[0].COMMENTS, /Sucursal elegida: Otras zonas\n/);
  assert.doesNotMatch(otras.leads[0].COMMENTS, /Ciudad de atención/);
});

test('el formulario no puede elegir equipo con `sucursal`: manda su ciudad aunque diga «chat» en otro campo', async () => {
  const bx = bitrixFalso();
  await createLead(good({ ciudad: 'Asunción', sucursal: 'cde', canal: 'chat' }), env, bx);
  assert.ok(ASUNCION.includes(bx.leads[0].ASSIGNED_BY_ID));
  assert.doesNotMatch(bx.leads[0].COMMENTS, /Enviado desde: chat/);
});

test('el chat completa lo que no manda: modelo por su nombre (o tal cual), tipo «Consulta» y el texto de `comentario`', () => {
  assert.equal(validate(delChat({ modelo: 'tank 500 hev' })).modelo, 'Tank 500 HEV 4x4');
  assert.equal(validate(delChat({ modelo: 'GWM Poer P500' })).modelo, 'Poer P500');
  assert.equal(validate(delChat({ modelo: 'new-h6-hev' })).modelo, 'New H6 HEV');
  assert.equal(validate(delChat({ modelo: 'Tank 300' })).modelo, 'Tank 300'); // no es un modelo de la web: va como lo escribió el chat
  assert.equal(validate(delChat({ modelo: '' })).modelo, '');
  assert.equal(validate(delChat()).tipo, 'Consulta');
  assert.equal(validate(delChat({ tipo: 'testdrive' })).tipo, 'Prueba de manejo');
  assert.equal(validate(delChat()).mensaje, 'Preguntó por el H6 GT y la financiación');
  assert.equal(validate(delChat({ comentarios: 'del formulario' })).mensaje, 'del formulario'); // el campo propio del sitio manda
  assert.equal(validate(delChat({ comentario: '' })).mensaje, null);
});

test('un prospecto del chat sin modelo ni sucursal igual se crea, con un título sin huecos', async () => {
  const bx = bitrixFalso();
  const res = await handle(pedidoDelChat(delChat({ modelo: '', sucursal: '' })), env, bx);
  assert.equal(res.status, 200);
  assert.equal(bx.leads[0].TITLE, 'Cliente del Chat - Consulta - GWM Web Santa Rosa');
  assert.equal(bx.leads[0].ADDRESS_CITY, undefined);
});

test('el chat no se salta la validación de nombre, teléfono ni honeypot', async () => {
  for (const invalido of [{ nombre: 'A' }, { telefono: '123' }, { email: 'no-es-correo' }]) {
    const bx = bitrixFalso();
    const res = await handle(pedidoDelChat(delChat(invalido)), env, bx);
    assert.equal(res.status, 422);
    assert.equal(bx.llamadas.length, 0);
  }
  const bx = bitrixFalso();
  const res = await handle(pedidoDelChat(delChat({ website: 'robot.test' })), env, bx);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(bx.leads.length, 0);
});

test('un reenvío del chat con el mismo identificador devuelve el mismo leadId sin duplicar', async () => {
  const bx = bitrixFalso(), cuerpo = delChat({ requestId: randomUUID() });
  const primero = await (await handle(pedidoDelChat(cuerpo), env, bx)).json();
  const segundo = await (await handle(pedidoDelChat(cuerpo), env, bx)).json();
  assert.deepEqual(segundo, primero);
  assert.equal(bx.leads.length, 1);
});
