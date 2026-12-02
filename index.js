require("dotenv").config({ quiet: true });

const crypto = require("node:crypto");
const express = require("express");
const { createClient } = require("@supabase/supabase-js");

const PORTA = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
// Usuaria dona do GET /transacoes (usuario 1 = Claudia). Nao e segredo, mas
// pode ser trocada pela variavel de ambiente USUARIO_ID sem mexer no codigo.
const USUARIO_ID = process.env.USUARIO_ID || "56110a42-9830-45a4-a00e-dc1239b34713";

// Sem as credenciais o servidor nao tem como gravar nada: melhor parar logo
// na subida do que aceitar requisicoes e falhar em todas.
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("Faltam SUPABASE_URL e/ou SUPABASE_KEY nas variaveis de ambiente (veja .env.example).");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const app = express();

// ---------------------------------------------------------------------------
// Webhook do Tally. Registrado ANTES do express.json() global: o segredo e
// conferido antes de ler o corpo, entao quem nao tem o segredo recebe 401
// sem que nada seja lido nem enviado ao banco.
// ---------------------------------------------------------------------------

const TALLY_SECRET = process.env.TALLY_SECRET;
if (!TALLY_SECRET) {
  console.warn("TALLY_SECRET nao definido: POST /webhooks/tally vai recusar tudo com 401.");
}

// Compara o texto puro em tempo constante para nao revelar o segredo pelo
// tempo de resposta. O timingSafeEqual exige tamanhos iguais: com tamanho
// diferente recusa direto (revela so o tamanho, nao o conteudo).
function segredoConfere(recebido) {
  if (!TALLY_SECRET || typeof recebido !== "string") return false;
  const a = Buffer.from(recebido);
  const b = Buffer.from(TALLY_SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function exigirSegredoTally(req, res, next) {
  if (!segredoConfere(req.get("x-tally-secret"))) {
    return res.status(401).json({ erro: "nao_autorizado" });
  }
  next();
}

// "1.250,80" -> 1250.8 | "1250,80" -> 1250.8 | "45,9" -> 45.9 | "300" -> 300
// Recusa formato americano ("1,250.80") e qualquer outra coisa. Converte via
// centavos inteiros para nao introduzir erro de ponto flutuante.
function lerValorBR(texto) {
  if (typeof texto !== "string") return null;
  const t = texto.trim();
  const m = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const inteiro = Number(m[1].replace(/\./g, ""));
  const cent = Number((m[2] || "0").padEnd(2, "0"));
  const total = inteiro * 100 + cent;
  return Number.isSafeInteger(total) ? total / 100 : null;
}

// "05/05/2025" -> "2025-05-05"; recusa datas que nao existem (31/02/2025).
function lerDataBR(texto) {
  if (typeof texto !== "string") return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(texto.trim());
  return m ? lerData(`${m[3]}-${m[2]}-${m[1]}`) : null;
}

app.post("/webhooks/tally", exigirSegredoTally, express.json(), async (req, res) => {
  const dados = req.body && req.body.data;
  const campos = dados && dados.fields;
  if (!campos || typeof campos !== "object") {
    return res.status(400).json({ erro: "payload_invalido" });
  }

  const valor = lerValorBR(campos.valor);
  if (valor === null || valor <= 0) return res.status(400).json({ erro: "valor_invalido" });

  const data_lancamento = lerDataBR(campos.data);
  if (data_lancamento === null) return res.status(400).json({ erro: "data_invalida" });

  if (typeof campos.email !== "string" || !campos.email.includes("@")) {
    return res.status(400).json({ erro: "email_invalido" });
  }

  if (campos.descricao != null && typeof campos.descricao !== "string") {
    return res.status(400).json({ erro: "descricao_invalida" });
  }

  // Conta e categoria em que os lancamentos do formulario caem.
  const conta_id = lerId(process.env.TALLY_CONTA_ID);
  const categoria_id = lerId(process.env.TALLY_CATEGORIA_ID);
  if (conta_id === null || categoria_id === null) {
    console.error("Defina TALLY_CONTA_ID e TALLY_CATEGORIA_ID nas variaveis de ambiente.");
    return res.status(500).json({ erro: "webhook_nao_configurado" });
  }

  try {
    // Descobre o dono pelo e-mail. (A regra "sem select antes do insert" vale
    // para lancamentos; aqui so se le a tabela usuarios.)
    const { data: usuario, error: erroUsuario } = await supabase
      .from("usuarios")
      .select("user_id")
      .eq("email", campos.email.trim().toLowerCase())
      .maybeSingle();

    if (erroUsuario) {
      console.error("Supabase recusou a busca do usuario:", erroUsuario);
      return res.status(500).json({ erro: "falha_ao_gravar" });
    }
    if (!usuario) return res.status(422).json({ erro: "usuario_nao_encontrado" });

    const linha = {
      user_id: usuario.user_id,
      conta_id,
      categoria_id,
      tipo: "saida",
      valor,
      data_lancamento,
      descricao: campos.descricao ?? null,
    };

    // O submissionId do Tally nao e gravado. Sem ele nao ha como reconhecer
    // reenvio: se o Tally mandar a mesma resposta duas vezes, viram dois lancamentos.
    const { data, error } = await supabase
      .from("lancamentos")
      .insert(linha)
      .select("lancamento_id")
      .single();

    if (error) {
      console.error("Supabase recusou o insert do Tally:", error);
      return res.status(500).json({ erro: "falha_ao_gravar" });
    }

    return res.status(201).json({ lancamento_id: data.lancamento_id });
  } catch (err) {
    console.error("Erro ao falar com o Supabase:", err);
    return res.status(500).json({ erro: "falha_ao_gravar" });
  }
});

app.use(express.json());

// Converte o valor recebido em numero. Aceita numero ou texto numerico
// simples ("89.05"). Devolve null para qualquer outra coisa.
function lerValor(valor) {
  if (typeof valor === "number") {
    return Number.isFinite(valor) ? valor : null;
  }
  if (typeof valor === "string" && /^\d+(\.\d+)?$/.test(valor.trim())) {
    return Number(valor.trim());
  }
  return null;
}

// Aceita inteiro positivo (1) ou texto com inteiro positivo ("1").
function lerId(id) {
  if (typeof id === "number" && Number.isInteger(id) && id > 0) return id;
  if (typeof id === "string" && /^[1-9]\d*$/.test(id.trim())) return Number(id.trim());
  return null;
}

// Aceita um UUID no formato 8-4-4-4-12 (ex.: "2230afaf-5456-4046-b1b5-823a5ae62428").
// Devolve em minusculas para gravar sempre do mesmo jeito.
function lerUuid(id) {
  if (typeof id !== "string") return null;
  const limpo = id.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(limpo) ? limpo : null;
}

// Aceita somente "AAAA-MM-DD" que seja uma data de verdade (recusa 2025-02-30).
function lerData(data) {
  if (typeof data !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return null;
  const d = new Date(`${data}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === data ? data : null;
}

const TIPOS = ["entrada", "saida"];

// Aceita somente "AAAA-MM" com mes de 01 a 12. Devolve o intervalo
// [primeiro dia do mes, primeiro dia do mes seguinte) ou null.
function lerMes(mes) {
  if (typeof mes !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) return null;
  const [ano, m] = mes.split("-").map(Number);
  const proximo = m === 12 ? `${ano + 1}-01` : `${ano}-${String(m + 1).padStart(2, "0")}`;
  return { inicio: `${mes}-01`, fim: `${proximo}-01` };
}

// Soma em centavos inteiros para nao acumular erro de ponto flutuante.
function centavos(valor) {
  return Math.round(Number(valor) * 100);
}

const TAMANHO_PAGINA = 1000; // limite padrao de linhas por consulta no Supabase

app.get("/health", (req, res) => {
  res.status(200).json({ servico: "financas-claudia", versao: "1.3.0" });
});

app.post("/lancamentos", async (req, res) => {
  const corpo = req.body || {};

  const valor = lerValor(corpo.valor);
  if (valor === null || valor <= 0) {
    return res.status(400).json({ erro: "valor_invalido" });
  }

  const user_id = lerUuid(corpo.user_id);
  if (user_id === null) return res.status(400).json({ erro: "user_id_invalido" });

  const conta_id = lerId(corpo.conta_id);
  if (conta_id === null) return res.status(400).json({ erro: "conta_id_invalido" });

  const categoria_id = lerId(corpo.categoria_id);
  if (categoria_id === null) return res.status(400).json({ erro: "categoria_id_invalido" });

  if (!TIPOS.includes(corpo.tipo)) {
    return res.status(400).json({ erro: "tipo_invalido" });
  }

  const data_lancamento = lerData(corpo.data_lancamento);
  if (data_lancamento === null) {
    return res.status(400).json({ erro: "data_lancamento_invalida" });
  }

  if (corpo.descricao != null && typeof corpo.descricao !== "string") {
    return res.status(400).json({ erro: "descricao_invalida" });
  }

  // Monta a linha campo a campo: nada alem destas colunas chega ao banco,
  // entao o cliente nao consegue mandar, por exemplo, um lancamento_id proprio.
  const linha = {
    user_id,
    conta_id,
    categoria_id,
    tipo: corpo.tipo,
    valor,
    data_lancamento,
    descricao: corpo.descricao ?? null,
  };

  try {
    const { data, error } = await supabase
      .from("lancamentos")
      .insert(linha)
      .select("lancamento_id")
      .single();

    if (error) {
      console.error("Supabase recusou o insert:", error);
      return res.status(500).json({ erro: "falha_ao_gravar" });
    }

    return res.status(201).json({ lancamento_id: data.lancamento_id });
  } catch (err) {
    // Falha de rede ou outra excecao inesperada ao falar com o Supabase.
    console.error("Erro ao falar com o Supabase:", err);
    return res.status(500).json({ erro: "falha_ao_gravar" });
  }
});

app.get("/transacoes", async (req, res) => {
  const periodo = lerMes(req.query.mes);
  if (periodo === null) {
    return res.status(400).json({ erro: "mes_invalido", formato_esperado: "AAAA-MM" });
  }

  try {
    // Busca em paginas para nao perder linhas se o mes passar de 1000 lancamentos.
    const lancamentos = [];
    for (let de = 0; ; de += TAMANHO_PAGINA) {
      const { data, error } = await supabase
        .from("lancamentos")
        .select("lancamento_id, conta_id, categoria_id, tipo, valor, data_lancamento, descricao")
        .eq("user_id", USUARIO_ID)
        .gte("data_lancamento", periodo.inicio)
        .lt("data_lancamento", periodo.fim)
        .order("data_lancamento", { ascending: true })
        .order("lancamento_id", { ascending: true })
        .range(de, de + TAMANHO_PAGINA - 1);

      if (error) {
        console.error("Supabase recusou a consulta:", error);
        return res.status(500).json({ erro: "falha_ao_consultar" });
      }
      lancamentos.push(...data);
      if (data.length < TAMANHO_PAGINA) break;
    }

    const soma = { entrada: 0, saida: 0 };
    for (const l of lancamentos) {
      if (l.tipo in soma) soma[l.tipo] += centavos(l.valor);
    }

    return res.status(200).json({
      mes: req.query.mes,
      quantidade: lancamentos.length,
      totais: {
        entrada: soma.entrada / 100,
        saida: soma.saida / 100,
        saldo: (soma.entrada - soma.saida) / 100,
      },
      lancamentos,
    });
  } catch (err) {
    console.error("Erro ao falar com o Supabase:", err);
    return res.status(500).json({ erro: "falha_ao_consultar" });
  }
});

// JSON malformado no corpo: responde 400 em JSON em vez da pagina HTML padrao.
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ erro: "json_invalido" });
  }
  console.error(err);
  res.status(500).json({ erro: "erro_interno" });
});

app.listen(PORTA, () => {
  console.log(`financas-claudia rodando na porta ${PORTA}`);
});
