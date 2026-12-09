import { describe, it, expect, vi } from "vitest";
import { crearManejadorChat } from "../api/_lib/chat-http.js";
import { crearAlmacenMemoria } from "../api/_lib/almacen-memoria.js";

const SESION = "s_7f3a9c2e41b84d0f";
const pedir = (body, ip = "190.152.10.20") => new Request("https://notaria41.vercel.app/api/chat", {
  method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": ip + ", 10.0.0.1" }, body: typeof body === "string" ? body : JSON.stringify({ aceptaTerminos: true, aceptaDatos: true, ...body })
});

function preparar({ respuestas = ["¡Hola! ¿En qué te ayudo?"], limites } = {}) {
  const almacen = crearAlmacenMemoria();
  const asistente = { atender: vi.fn(async () => respuestas) };
  const m = crearManejadorChat({ asistente, almacen, ahora: () => 1_000_000, limites: limites || { porSesion: 3, porIp: 5, porDia: 100 } });
  return { m, asistente, almacen };
}

describe("API del chat web", () => {
  it("atiende el mensaje como canal web y devuelve las respuestas", async () => {
    const { m, asistente } = preparar();
    const r = await m.POST(pedir({ sesion: SESION, texto: "hola" }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ respuestas: ["¡Hola! ¿En qué te ayudo?"], tarjetas: [] });
    expect(asistente.atender.mock.calls[0][0]).toMatchObject({ de: "web:" + SESION, canal: "web", tipo: "texto", texto: "hola" });
  });

  it("indica que hay otra respuesta en curso cuando el asistente no tomó el turno", async () => {
    const { m } = preparar({ respuestas: [] });
    expect(await (await m.POST(pedir({ sesion: SESION, texto: "hola" }))).json()).toEqual({ respuestas: [], tarjetas: [], ocupado: true });
  });

  it("rechaza una sesión inválida, un texto vacío o demasiado largo", async () => {
    const { m, asistente } = preparar();
    expect((await m.POST(pedir({ sesion: "x", texto: "hola" }))).status).toBe(400);
    expect((await m.POST(pedir({ sesion: SESION, texto: "   " }))).status).toBe(400);
    expect((await m.POST(pedir({ sesion: SESION, texto: "a".repeat(1001) }))).status).toBe(400);
    expect((await m.POST(pedir("no es json"))).status).toBe(400);
    expect(asistente.atender).not.toHaveBeenCalled();
  });

  it("limita los mensajes por sesión", async () => {
    const { m } = preparar();
    for (let i = 0; i < 3; i++) expect((await m.POST(pedir({ sesion: SESION, texto: "hola" }))).status).toBe(200);
    const r = await m.POST(pedir({ sesion: SESION, texto: "hola" }));
    expect(r.status).toBe(429);
    expect((await r.json()).error).toMatch(/Llama a la notaría/);
  });

  it("limita los mensajes por dirección IP aunque cambie la sesión", async () => {
    const { m } = preparar();
    for (let i = 0; i < 5; i++) await m.POST(pedir({ sesion: SESION + i, texto: "hola" }));
    expect((await m.POST(pedir({ sesion: SESION + "x", texto: "hola" }))).status).toBe(429);
  });

  it("tiene un tope diario global para acotar el costo", async () => {
    const { m } = preparar({ limites: { porSesion: 100, porIp: 100, porDia: 2 } });
    await m.POST(pedir({ sesion: SESION, texto: "hola" }, "1.1.1.1"));
    await m.POST(pedir({ sesion: SESION + "b", texto: "hola" }, "2.2.2.2"));
    expect((await m.POST(pedir({ sesion: SESION + "c", texto: "hola" }, "3.3.3.3"))).status).toBe(429);
  });

  it("no guarda la IP en claro", async () => {
    const { m, almacen } = preparar();
    const espia = vi.spyOn(almacen, "contarUso");
    await m.POST(pedir({ sesion: SESION, texto: "hola" }));
    expect(JSON.stringify(espia.mock.calls)).not.toContain("190.152.10.20");
  });
});

it("devuelve las tarjetas de cita con subida habilitada", async () => {
  const { m, asistente } = preparar();
  asistente.atender.mockImplementation(async (_, { eventos }) => {
    eventos.push({ tipo: "cita", resumen: { tipo: "cita", codigo: "4821", subirDocumentos: false } });
    return ["Tu ticket es 4821"];
  });
  expect(await (await m.POST(pedir({ sesion: SESION, texto: "cita" }))).json()).toMatchObject({ tarjetas: [{ codigo: "4821", subirDocumentos: true }] });
});
it("la tarjeta lleva el enlace para guardar el trámite solo si el asistente lo emitió", async () => {
  const { m, asistente } = preparar();
  const vinculo = { token: "a".repeat(43), expira: 1_000_000 + 864e5 };
  asistente.atender.mockImplementation(async (_, { eventos }) => {
    eventos.push({ tipo: "cita", resumen: { codigo: "4821" }, vinculo }, { tipo: "cita", resumen: { codigo: "4822" } });
    return ["ok"];
  });
  const { tarjetas } = await (await m.POST(pedir({ sesion: SESION, texto: "cita" }))).json();
  expect(tarjetas[0]).toEqual({ codigo: "4821", subirDocumentos: true, vinculo });
  expect(tarjetas[1]).toEqual({ codigo: "4822", subirDocumentos: true });
});
it("apaga el chat y respeta el interruptor de documentos en tarjetas", async () => {
  const { m, almacen, asistente } = preparar();
  await almacen.guardarAjuste("funcion.chatWeb", "0", "admin");
  const r = await m.POST(pedir({})); expect(r.status).toBe(503); expect((await r.json()).apagada).toBe(true);
  await almacen.guardarAjuste("funcion.chatWeb", "1", "admin");
  await almacen.guardarAjuste("funcion.documentos", "0", "admin");
  asistente.atender.mockImplementation(async (m, { eventos }) => { eventos.push({ tipo: "cita", resumen: { codigo: "1234" } }); return ["ok"]; });
  expect((await (await m.POST(pedir({ sesion: SESION, texto: "hola" }))).json()).tarjetas[0].subirDocumentos).toBe(false);
});

it("sin las dos casillas no se atiende el chat; con ellas queda una sola constancia por conversación", async () => {
  const { m, asistente, almacen } = preparar();
  for (const falta of [{ aceptaTerminos: false }, { aceptaDatos: false }]) {
    const r = await m.POST(pedir({ sesion: SESION, texto: "hola", ...falta }));
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ aceptacion: true });
  }
  expect(asistente.atender).not.toHaveBeenCalled();
  await m.POST(pedir({ sesion: SESION, texto: "hola" }));
  await m.POST(pedir({ sesion: SESION, texto: "otra pregunta" }));
  const registros = await almacen.consentimientos();
  expect(registros).toHaveLength(1);
  expect(registros[0]).toMatchObject({ canal: "chat-web", aviso: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), terminos: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  expect(registros[0].titular).toMatch(/^[0-9a-f]{32}$/);
  expect(JSON.stringify(registros)).not.toContain(SESION);
});
