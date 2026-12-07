import 'dotenv/config';
import dgram from 'node:dgram';
import radius from 'radius';

const RADIUS_HOST = process.env.RADIUS_HOST?.trim();
const RADIUS_PORT = Number(process.env.RADIUS_AUTH_PORT || 1812);
const RADIUS_SECRET = process.env.RADIUS_SECRET;
const RADIUS_NAS_IDENTIFIER = process.env.RADIUS_NAS_IDENTIFIER?.trim() || 'interjato-sgi';
const configuredTimeout = Number(process.env.RADIUS_TIMEOUT_MS || 2500);
const RADIUS_TIMEOUT_MS = Number.isFinite(configuredTimeout)
  ? Math.min(Math.max(configuredTimeout, 500), 10000)
  : 2500;

export function isRadiusEnabled() {
  return Boolean(RADIUS_HOST && RADIUS_SECRET && Number.isInteger(RADIUS_PORT) && RADIUS_PORT > 0 && RADIUS_PORT <= 65535);
}

export async function authenticateWithRadius(username, password) {
  if (!isRadiusEnabled()) throw new Error('Autenticação RADIUS não está configurada.');

  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername || normalizedUsername.length > 256 || Array.from(normalizedUsername).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    return false;
  }
  if (typeof password !== 'string' || !password || password.length > 1024) return false;

  const requestPacket = radius.encode({
    code: 'Access-Request',
    secret: RADIUS_SECRET,
    add_message_authenticator: true,
    attributes: [
      ['User-Name', normalizedUsername],
      ['User-Password', password],
      ['NAS-Identifier', RADIUS_NAS_IDENTIFIER],
      ['NAS-Port-Type', 'Virtual'],
    ],
  });

  const socket = dgram.createSocket('udp4');
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let attempts = 0;
      let timer;
      const finish = (error, accepted = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.close();
        if (error) reject(error);
        else resolve(accepted);
      };
      const send = () => {
        attempts += 1;
        socket.send(requestPacket, RADIUS_PORT, RADIUS_HOST, (error) => {
          if (error) finish(new Error('Não foi possível enviar a solicitação ao RADIUS.'));
        });
      };
      const armTimeout = () => {
        timer = setTimeout(() => {
          if (attempts < 2) {
            send();
            armTimeout();
          }
          else finish(new Error('O servidor RADIUS não respondeu a tempo.'));
        }, RADIUS_TIMEOUT_MS);
      };

      socket.on('message', (responsePacket) => {
        if (responsePacket.length < 20 || responsePacket[1] !== requestPacket[1]) return;
        if (!radius.verify_response({ request: requestPacket, response: responsePacket, secret: RADIUS_SECRET })) return;
        let response;
        try {
          response = radius.decode({ packet: responsePacket, secret: RADIUS_SECRET });
        } catch {
          return finish(new Error('Resposta inválida do servidor RADIUS.'));
        }
        if (response.code === 'Access-Accept') return finish(null, true);
        if (response.code === 'Access-Reject') return finish(null, false);
        finish(new Error('O servidor RADIUS solicitou um desafio não suportado pelo formulário de login.'));
      });

      socket.on('error', () => finish(new Error('Falha na comunicação com o servidor RADIUS.')));
      send();
      armTimeout();
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('O servidor RADIUS')) throw error;
    throw new Error('Falha na comunicação com o servidor RADIUS.', { cause: error });
  }
}
