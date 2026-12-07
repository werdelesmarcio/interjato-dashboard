#!/usr/bin/env node
/**
 * Script de Inicialização - Criar Admin se não existir
 * Uso: node init-admin.js
 */

import 'dotenv/config';
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";

const prisma = new PrismaClient();

async function main() {
  console.log("🔍 Verificando banco de dados...");

  // Verificar se já existe usuário admin
  const existingAdmin = await prisma.user.findUnique({
    where: { username: "admin" },
  });

  if (existingAdmin) {
    console.log("✅ Usuário admin já existe no banco de dados");
    console.log(`   Nome: ${existingAdmin.name}`);
    console.log(`   Role: ${existingAdmin.role}`);
    return;
  }

  const initialPassword = process.env.ADMIN_PASSWORD;
  if (!initialPassword || initialPassword.length < 12) {
    throw new Error("Defina ADMIN_PASSWORD no ambiente com pelo menos 12 caracteres para criar o administrador.");
  }

  console.log("📝 Criando usuário administrador...");

  // Criar hash da senha
  const passwordHash = await bcrypt.hash(initialPassword, 10);

  // Criar usuário admin
  await prisma.user.create({
    data: {
      username: "admin",
      passwordHash: passwordHash,
      name: "Administrador",
      role: "admin",
    },
  });

  console.log("✅ Usuário admin criado com sucesso!");
  console.log("");
  console.log("📋 Usuário de acesso:");
  console.log("   Usuário: admin");
  console.log("   Senha: definida por ADMIN_PASSWORD");
  console.log("");
  console.log("⚠️  IMPORTANTE:");
  console.log(
    "   1. Altere a senha logo após o primeiro login"
  );
  console.log(
    "   2. Crie outras contas de usuário conforme necessário"
  );
  console.log(
    "   3. Consulte REGRAS_DE_NEGOCIO.md para detalhes de perfis"
  );
}

main()
  .catch((error) => {
    console.error("❌ Erro ao inicializar admin:", error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
