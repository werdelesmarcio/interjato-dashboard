import 'dotenv/config';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import qrcode from 'qrcode';
import { PrismaClient } from '@prisma/client';
import { authenticateWithRadius, isRadiusEnabled } from './radius-auth.js';

const prisma = new PrismaClient();

// Utilitários de MFA / TOTP Customizados e Auditáveis (Sem dependência de otplib)
function base32Decode(base32) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bytes = [];
    let val = 0;
    let count = 0;
    for (let i = 0; i < base32.length; i++) {
        const char = base32[i].toUpperCase();
        if (char === '=') break;
        const idx = alphabet.indexOf(char);
        if (idx === -1) throw new Error('Invalid base32 character');
        val = (val << 5) | idx;
        count += 5;
        if (count >= 8) {
            bytes.push((val >> (count - 8)) & 255);
            count -= 8;
        }
    }
    return Buffer.from(bytes);
}

// Armazenamento temporário server-side para segredos MFA pendentes de ativação (TTL 10 min)
const pendingMfaSecrets = new Map();
// Proteção contra replay de códigos TOTP já utilizados (TTL 90s)
const usedTotpCodes = new Map();

function verifyTOTP(token, secret, window = 1, timeStep = 30, replayKey = null) {
    if (!token || !secret || !/^\d{6}$/.test(String(token))) return false;
    const now = Date.now();
    if (replayKey) {
        for (const [k, exp] of usedTotpCodes.entries()) {
            if (exp <= now) usedTotpCodes.delete(k);
        }
        const fullKey = `${replayKey}:${token}`;
        if (usedTotpCodes.has(fullKey)) return false;
    }
    try {
        const key = base32Decode(secret);
        const epoch = Math.floor(now / 1000);
        const currentCounter = Math.floor(epoch / timeStep);
        
        for (let i = -window; i <= window; i++) {
            const counter = currentCounter + i;
            const buffer = Buffer.alloc(8);
            buffer.writeBigInt64BE(BigInt(counter));
            
            const hmac = crypto.createHmac('sha1', key).update(buffer).digest();
            const offset = hmac[hmac.length - 1] & 0xf;
            const code = ((hmac[offset] & 0x7f) << 24) |
                         ((hmac[offset + 1] & 0xff) << 16) |
                         ((hmac[offset + 2] & 0xff) << 8) |
                         (hmac[offset + 3] & 0xff);
                         
            const generatedToken = String(code % 1000000).padStart(6, '0');
            if (generatedToken === String(token)) {
                if (replayKey) {
                    usedTotpCodes.set(`${replayKey}:${token}`, now + 90 * 1000);
                }
                return true;
            }
        }
    } catch (e) {
        console.error("Erro na verificação de TOTP:", e);
    }
    return false;
}

function generateRandomBase32Secret(length = 16) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let secret = '';
    const bytes = crypto.randomBytes(length);
    for (let i = 0; i < length; i++) {
        secret += alphabet[bytes[i] % alphabet.length];
    }
    return secret;
}

const JWT_SECRET = globalThis.process?.env?.JWT_SECRET || (() => {
    console.warn("⚠️  JWT_SECRET não definido no ambiente; gerando chave efêmera (sessões serão invalidadas ao reiniciar).");
    return crypto.randomBytes(32).toString('hex');
})();
const SESSION_EXPIRY_MS = Number(globalThis.process?.env?.SESSION_EXPIRY || 60 * 60 * 1000);
const COOKIE_SECURE = globalThis.process?.env?.COOKIE_SECURE === 'true';

export function getAuthCookieOptions() {
    return {
        httpOnly: true,
        secure: COOKIE_SECURE,
        sameSite: 'strict',
    };
}

export function setAuthCookie(res, token) {
    res.cookie('authToken', token, {
        ...getAuthCookieOptions(),
        expires: new Date(Date.now() + SESSION_EXPIRY_MS),
    });
}

export function validatePasswordStrength(password) {
    if (!password || password.length < 8) {
        return "A senha deve ter no mínimo 8 caracteres.";
    }
    if (!/[A-Z]/.test(password)) {
        return "A senha deve conter pelo menos uma letra maiúscula.";
    }
    if (!/[a-z]/.test(password)) {
        return "A senha deve conter pelo menos uma letra minúscula.";
    }
    if (!/[0-9]/.test(password)) {
        return "A senha deve conter pelo menos um número.";
    }
    if (!/[!@#$%^&*(),.?":{}|<>_\-+=]/.test(password)) {
        return "A senha deve conter pelo menos um caractere especial (ex: !, @, #, $, etc.).";
    }
    return null;
}

function createToken(user) {
    return jwt.sign(
        { userId: user.id, username: user.username, name: user.name, role: user.role },
        JWT_SECRET,
        { expiresIn: Math.max(60, Math.floor(SESSION_EXPIRY_MS / 1000)) }
    );
}

export async function getUsers() {
    return await prisma.user.findMany({
        select: {
            id: true,
            username: true,
            name: true,
            role: true,
            authProvider: true,
            mfaEnabled: true,
            accessGroups: { select: { group: { select: { id: true, name: true } } } },
        }
    });
}

export async function getUserById(id) {
    return await prisma.user.findUnique({
        where: { id },
        select: {
            id: true,
            username: true,
            name: true,
            role: true,
            authProvider: true,
            mfaEnabled: true,
            accessGroups: { select: { group: { select: { id: true, name: true } } } },
        }
    });
}

export async function registerActiveDirectoryUser({ username, name, password }) {
    if (!isRadiusEnabled()) {
        return { error: 'O cadastro pelo RADIUS não está habilitado.', status: 503 };
    }
    const normalizedUsername = String(username || '').trim().toLowerCase();
    const normalizedName = String(name || '').trim();
    if (normalizedUsername.length < 3 || normalizedUsername.length > 256) {
        return { error: 'Informe um usuário AD válido.', status: 400 };
    }
    if (normalizedName.length < 2 || normalizedName.length > 120) {
        return { error: 'Informe seu nome completo.', status: 400 };
    }

    try {
        const accepted = await authenticateWithRadius(normalizedUsername, password);
        if (!accepted) return { error: 'As credenciais corporativas foram rejeitadas.', status: 401 };
    } catch {
        return { error: 'Não foi possível consultar o servidor RADIUS.', status: 503 };
    }

    const existing = await prisma.user.findUnique({ where: { username: normalizedUsername } });
    if (existing) {
        return { error: 'Este usuário já está cadastrado. Acesse pelo formulário de login.', status: 409 };
    }

    // A senha AD nunca é armazenada. O hash aleatório evita que a conta autentique
    // pelo mecanismo local caso o provider seja alterado acidentalmente.
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    try {
        const user = await prisma.user.create({
            data: {
                username: normalizedUsername,
                passwordHash,
                name: normalizedName,
                role: 'leitor',
                authProvider: 'radius',
            },
        });
        // eslint-disable-next-line no-unused-vars
        const { passwordHash: _, mfaSecret: __, ...safeUser } = user;
        return { user: safeUser, token: createToken(user) };
    } catch {
        return { error: 'Não foi possível concluir o cadastro. Verifique se o usuário já existe.', status: 409 };
    }
}

export function activeDirectoryOptions() {
    return { activeDirectoryEnabled: isRadiusEnabled() };
}

export async function updateOwnProfile(id, { name, username, currentPassword, newPassword }) {
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return { error: 'Usuário não encontrado.', status: 404 };

    if (user.authProvider === 'radius' && (username !== undefined || newPassword)) {
        return { error: 'Usuário e senha são gerenciados pelo serviço corporativo.', status: 400 };
    }

    const trimmedName = name !== undefined ? name.trim() : undefined;
    if (trimmedName !== undefined && trimmedName.length === 0) {
        return { error: 'O nome completo não pode ficar vazio.', status: 400 };
    }

    const trimmedUsername = username !== undefined ? username.trim() : undefined;
    if (trimmedUsername !== undefined && trimmedUsername.length < 3) {
        return { error: 'O nome de usuário deve ter no mínimo 3 caracteres.', status: 400 };
    }

    if (trimmedUsername && trimmedUsername !== user.username) {
        const existing = await prisma.user.findUnique({ where: { username: trimmedUsername } });
        if (existing) {
            return { error: 'Este nome de usuário já está em uso.', status: 400 };
        }
    }

    let updatedHash = user.passwordHash;
    if (newPassword) {
        const passwordError = validatePasswordStrength(newPassword);
        if (passwordError) {
            return { error: passwordError, status: 400 };
        }
        if (!currentPassword || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
            return { error: 'A senha atual está incorreta.', status: 400 };
        }
        updatedHash = await bcrypt.hash(newPassword, 10);
    }

    const updatedUser = await prisma.user.update({
        where: { id },
        data: {
            name: trimmedName || user.name,
            username: trimmedUsername || user.username,
            passwordHash: updatedHash,
        }
    });

    // eslint-disable-next-line no-unused-vars
    const { passwordHash: _, mfaSecret: __, ...safeUser } = updatedUser;

    return { user: safeUser, token: createToken(updatedUser) };
}

async function validateAccessGroupIds(groupIds) {
    if (groupIds === undefined) return undefined;
    if (!Array.isArray(groupIds) || groupIds.some((id) => !Number.isInteger(Number(id)) || Number(id) < 1)) {
        throw new Error('A lista de grupos de acesso é inválida.');
    }
    const normalizedIds = [...new Set(groupIds.map(Number))];
    if (normalizedIds.length) {
        const count = await prisma.accessGroup.count({ where: { id: { in: normalizedIds } } });
        if (count !== normalizedIds.length) throw new Error('Um ou mais grupos de acesso não existem.');
    }
    return normalizedIds;
}

export async function addUser({ username, password, name, role, groupIds }) {
    if (!username || username.trim().length < 3) {
        throw new Error('O nome de usuário deve ter no mínimo 3 caracteres.');
    }
    const passwordError = validatePasswordStrength(password);
    if (passwordError) {
        throw new Error(passwordError);
    }
    
    const existing = await prisma.user.findUnique({ where: { username } });
    if (existing) {
        throw new Error('Este nome de usuário já está cadastrado.');
    }

    const normalizedGroupIds = await validateAccessGroupIds(groupIds);
    const passwordHash = await bcrypt.hash(password, 10);
    const newUser = await prisma.user.create({
        data: {
            username,
            passwordHash,
            name,
            role: role || 'user',
            ...(normalizedGroupIds !== undefined ? {
                accessGroups: {
                    create: normalizedGroupIds.map((groupId) => ({ group: { connect: { id: groupId } } })),
                },
            } : {}),
        },
        include: {
            accessGroups: { select: { group: { select: { id: true, name: true } } } },
        }
    });

    // eslint-disable-next-line no-unused-vars
    const { passwordHash: _passwordHash, mfaSecret: __, ...user } = newUser;
    return user;
}

export async function updateUser(id, { name, username, role, groupIds }) {
    try {
        const existingUser = await prisma.user.findUnique({ where: { id } });
        if (!existingUser) {
            return { error: 'Usuário não encontrado.', status: 404 };
        }

        const trimmedUsername = username?.trim();
        if (trimmedUsername && trimmedUsername !== existingUser.username) {
            const conflict = await prisma.user.findUnique({ where: { username: trimmedUsername } });
            if (conflict) {
                return { error: 'Este nome de usuário já está cadastrado.', status: 400 };
            }
        }

        const normalizedGroupIds = await validateAccessGroupIds(groupIds);

        const updatedUser = await prisma.user.update({
            where: { id },
            data: {
                name: name?.trim() || undefined,
                username: trimmedUsername || undefined,
                role: role || undefined,
                ...(normalizedGroupIds !== undefined ? {
                    accessGroups: {
                        deleteMany: {},
                        create: normalizedGroupIds.map((groupId) => ({ group: { connect: { id: groupId } } })),
                    },
                } : {}),
            },
            include: {
                accessGroups: { select: { group: { select: { id: true, name: true } } } },
            }
        });

        // eslint-disable-next-line no-unused-vars
        const { passwordHash: _, mfaSecret: __, ...safeUser } = updatedUser;
        return { user: safeUser };
    } catch (error) {
        if (error.message === 'A lista de grupos de acesso é inválida.' || error.message === 'Um ou mais grupos de acesso não existem.') {
            return { error: error.message, status: 400 };
        }
        return { error: 'Erro ao atualizar usuário.', status: 500 };
    }
}

export async function deleteUser(id) {
    try {
        await prisma.user.delete({ where: { id } });
        return true;
    } catch {
        return false;
    }
}

export async function mfaSetup(userId) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { error: 'Usuário não encontrado.', status: 404 };

    const secret = generateRandomBase32Secret();
    pendingMfaSecrets.set(userId, { secret, expiresAt: Date.now() + 10 * 60 * 1000 });
    const otpauth = `otpauth://totp/SGI-Interjato:${user.username}?secret=${secret}&issuer=SGI-Interjato`;
    const qrCodeDataUrl = await qrcode.toDataURL(otpauth);

    return { secret, qrCodeDataUrl };
}

export async function mfaVerifyAndEnable(userId, { code }) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { error: 'Usuário não encontrado.', status: 404 };

    const pending = pendingMfaSecrets.get(userId);
    if (!pending || pending.expiresAt < Date.now()) {
        pendingMfaSecrets.delete(userId);
        return { error: 'Sessão de configuração MFA expirada. Inicie a configuração novamente.', status: 400 };
    }

    const verified = verifyTOTP(code, pending.secret, 1, 30, `setup-${userId}`);

    if (!verified) {
        return { error: 'Código de verificação inválido. Tente novamente.', status: 400 };
    }

    pendingMfaSecrets.delete(userId);
    await prisma.user.update({
        where: { id: userId },
        data: {
            mfaSecret: pending.secret,
            mfaEnabled: true,
        }
    });

    return { success: true, user: await getUserById(userId) };
}

export async function mfaDisable(userId, { password }) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { error: 'Usuário não encontrado.', status: 404 };

    if (user.authProvider === 'radius') {
        try {
            if (!await authenticateWithRadius(user.username, password)) {
                return { error: 'Senha incorreta.', status: 400 };
            }
        } catch {
            return { error: 'Senha incorreta.', status: 400 };
        }
    } else if (!password || !(await bcrypt.compare(password, user.passwordHash))) {
        return { error: 'Senha incorreta.', status: 400 };
    }

    await prisma.user.update({
        where: { id: userId },
        data: {
            mfaEnabled: false,
            mfaSecret: null,
        }
    });

    return { success: true, user: await getUserById(userId) };
}

export async function login(req, res) {
    try {
        const { username, password, code } = req.body;

        if (!username || !password) {
            return res.status(400).json({ message: 'Usuário e senha são obrigatórios.' });
        }

        const loginUsername = String(username).trim();
        const user = await prisma.user.findUnique({ where: { username: loginUsername } })
            || await prisma.user.findUnique({ where: { username: loginUsername.toLowerCase() } });

        if (!user) {
            return res.status(401).json({ message: 'Credenciais inválidas.' });
        }

        if (user.authProvider === 'radius') {
            try {
                if (!await authenticateWithRadius(user.username, password)) {
                    return res.status(401).json({ message: 'Credenciais inválidas.' });
                }
            } catch {
                return res.status(503).json({ message: 'Não foi possível consultar o servidor RADIUS.' });
            }
            if (user.mfaEnabled) {
                if (!code) return res.status(200).json({ mfaRequired: true });
                if (!verifyTOTP(code, user.mfaSecret, 1, 30, `login-${user.id}`)) {
                    return res.status(401).json({ message: 'Código MFA de 6 dígitos inválido ou expirado.' });
                }
            }
            const token = createToken(user);
            setAuthCookie(res, token);
            // eslint-disable-next-line no-unused-vars
            const { passwordHash: _, mfaSecret: __, ...safeUser } = user;
            return res.json({ user: safeUser });
        }

        const result = await bcrypt.compare(password, user.passwordHash);
        if (!result) {
            return res.status(401).json({ message: 'Credenciais inválidas.' });
        }

        // Se MFA estiver habilitado para este usuário
        if (user.mfaEnabled) {
            if (!code) {
                return res.status(200).json({ mfaRequired: true });
            }

            const verified = verifyTOTP(code, user.mfaSecret, 1, 30, `login-${user.id}`);

            if (!verified) {
                return res.status(401).json({ message: 'Código MFA de 6 dígitos inválido ou expirado.' });
            }
        }

        const token = createToken(user);
        setAuthCookie(res, token);

        // eslint-disable-next-line no-unused-vars
        const { passwordHash: _, mfaSecret: __, ...safeUser } = user;
        res.json({ user: safeUser });
    } catch (error) {
        console.error('Erro ao processar login:', error);
        res.status(500).json({ message: 'Erro interno ao processar autenticação.' });
    }
}

export function logout(req, res) {
    res.clearCookie('authToken', getAuthCookieOptions());
    res.status(200).json({ message: 'Logout realizado com sucesso.' });
}

export function verifyToken(req, res, next) {
    const token = req.cookies.authToken;

    if (token == null) {
        return res.sendStatus(401); // Unauthorized
    }

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) {
            return res.sendStatus(403); // Forbidden
        }
        req.user = user;
        next();
    });
}

export async function ensureDefaultUsers() {
    // Migração de possíveis roles 'operator' remanescentes para 'operador'
    await prisma.user.updateMany({
        where: { role: 'operator' },
        data: { role: 'operador' }
    });

    if (globalThis.process?.env?.SEED_DEFAULT_USERS !== 'true') {
        return;
    }

    const defaultUsers = [
        { username: 'auditor', name: 'Auditor do SGI', role: 'auditor', password: process.env.DEFAULT_AUDITOR_PASSWORD, passwordVariable: 'DEFAULT_AUDITOR_PASSWORD' },
        { username: 'marcio.soares', name: 'Márcio Soares', role: 'operador', password: process.env.DEFAULT_OPERATOR_PASSWORD, passwordVariable: 'DEFAULT_OPERATOR_PASSWORD' },
        { username: 'wallyson.silva', name: 'Wallyson Silva', role: 'operador', password: process.env.DEFAULT_OPERATOR_PASSWORD, passwordVariable: 'DEFAULT_OPERATOR_PASSWORD' },
    ];

    for (const defaultUser of defaultUsers) {
        const existingUser = await prisma.user.findUnique({ where: { username: defaultUser.username } });
        if (existingUser) continue;
        if (!defaultUser.password || defaultUser.password.length < 12) {
            throw new Error(`Defina ${defaultUser.passwordVariable} com pelo menos 12 caracteres para criar o usuário ${defaultUser.username}.`);
        }

        const passwordHash = await bcrypt.hash(defaultUser.password, 10);
        await prisma.user.create({
            data: {
                username: defaultUser.username,
                passwordHash,
                name: defaultUser.name,
                role: defaultUser.role,
            }
        });
        console.log(`Usuário ${defaultUser.username} padrão criado com sucesso.`);
    }
}
