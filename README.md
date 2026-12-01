# Cl-udia_backend

## GET /transacoes?mes=AAAA-MM

Lista os lançamentos da usuária 1 (Cláudia) no mês e os totais por tipo.

**Entrada** — parâmetro `mes` na URL, formato `AAAA-MM` (mês de `01` a `12`).
O período vai do dia 1 do mês (inclusive) ao dia 1 do mês seguinte (exclusive).

**Saída 200**

```json
{
  "mes": "2025-05",
  "quantidade": 89,
  "totais": { "entrada": 7380.7, "saida": 22407.22, "saldo": -15026.52 },
  "lancamentos": [
    { "lancamento_id": 722, "conta_id": 3, "categoria_id": 7, "tipo": "saida",
      "valor": 402.74, "data_lancamento": "2025-05-01", "descricao": "sed" }
  ]
}
```

- Lançamentos ordenados por `data_lancamento` e depois `lancamento_id`.
- Totais somados em centavos (sem erro de arredondamento); `saldo = entrada - saida`.
- Mês sem lançamentos: 200 com lista vazia e totais zerados.

**Mês inválido → 400** `{"erro":"mes_invalido","formato_esperado":"AAAA-MM"}`
Vale para: `mes` ausente, `2025-13`, `2025-00`, `2025-5`, `05-2025`, texto qualquer, ou `mes` repetido na URL.

**Falha no Supabase → 500** `{"erro":"falha_ao_consultar"}`

**Configuração** — nenhuma chave no código. `SUPABASE_URL` e `SUPABASE_KEY` vêm das variáveis de ambiente
(`.env` local, painel *Variables* no Railway). `USUARIO_ID` é opcional e troca a usuária consultada.
