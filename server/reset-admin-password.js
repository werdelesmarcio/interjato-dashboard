import 'dotenv/config';
import bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function resetAdminPassword() {
    try {
        const newPassword = process.env.ADMIN_PASSWORD;
        if (!newPassword || newPassword.length < 12) {
            throw new Error('Defina ADMIN_PASSWORD com pelo menos 12 caracteres no ambiente.');
        }
        const passwordHash = await bcrypt.hash(newPassword, 10);

        // Verifica se o usuário admin existe
        let admin = await prisma.user.findUnique({ where: { username: 'admin' } });

        if (!admin) {
            // Se não existir, cria o usuário admin
            admin = await prisma.user.create({
                data: {
                    username: 'admin',
                    passwordHash,
                    name: 'Administrador',
                    role: 'admin',
                }
            });
            console.log('✓ Usuário admin criado com sucesso!');
        } else {
            // Se existir, atualiza a senha
            await prisma.user.update({
                where: { username: 'admin' },
                data: { passwordHash }
            });
            console.log('✓ Senha do usuário admin resetada com sucesso!');
        }

        console.log('\nA senha do usuário admin foi definida pelo valor de ADMIN_PASSWORD.');
        process.exit(0);
    } catch (error) {
        console.error('✗ Erro ao resetar senha:', error.message);
        process.exit(1);
    } finally {
        await prisma.$disconnect();
    }
}

resetAdminPassword();
