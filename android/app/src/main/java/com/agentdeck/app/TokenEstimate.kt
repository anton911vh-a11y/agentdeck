package com.agentdeck.app

/** Rough client-side token estimate, mirroring the desktop client. */
internal object TokenEstimate {
    private val MODEL_CONTEXT = mapOf(
        "deepseek-v4.1-flash" to 632_000,
        "deepseek-flash" to 632_000,
        "deepseek-v4-pro" to 128_000,
        "deepseek-v4.1" to 128_000,
        "GigaChat-4-Reasoning" to 311_296,
        "GigaChat 4" to 311_296,
        "gpt-6.2-sol" to 128_000,
        "gpt-6.2-astra" to 128_000,
        "gpt-6.1-terra" to 128_000,
        "claude-sonnet-4.6" to 128_000,
        "GLM-5.4" to 200_000,
        "GLM-5.3" to 200_000,
        "GLM-5.3-Flash" to 200_000,
        "GLM-5.1" to 200_000,
        "GLM-5" to 200_000,
        "GLM-4.7" to 200_000,
        "GLM-4.6" to 200_000,
        "GLM-4.5" to 128_000,
    )
    private val HARNESS_DEFAULT_MODEL = mapOf(
        "dsh" to "deepseek-v4.1-flash",
        "antigravity" to "claude-sonnet-4.6",
        "opencode" to "GLM-4.6",
        "zcode" to "GLM-5.3-Flash",
        "codex" to "gpt-6.2-sol",
        "claude" to "claude-sonnet-4.6",
        "gemini" to "gpt-6.2-sol",
    )
    private const val DEFAULT_CONTEXT = 128_000

    fun estimateTokens(text: String): Int {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return 0
        var eastAsian = 0
        var cyrillic = 0
        var latin = 0
        var spaces = 0
        var index = 0
        while (index < trimmed.length) {
            val code = trimmed.codePointAt(index)
            index += Character.charCount(code)
            when {
                code > 0x2e80 && code < 0x9fff -> eastAsian++
                code in 0x0400..0x04ff -> cyrillic++
                code == ' '.code || code == '\n'.code || code == '\t'.code -> spaces++
                code < 0x80 -> latin++
            }
        }
        return kotlin.math.ceil(eastAsian / 1.2 + cyrillic / 1.8 + latin / 4.0 + spaces / 10.0).toInt() + 1
    }

    fun taskBudget(prompt: String): Int {
        val input = estimateTokens(prompt)
        return minOf(input * 3, input + 8_000)
    }

    fun contextWindow(agentId: String): Pair<String, Int> {
        val model = HARNESS_DEFAULT_MODEL[agentId] ?: return "" to DEFAULT_CONTEXT
        val context = MODEL_CONTEXT.entries.firstOrNull { it.key.equals(model, ignoreCase = true) }?.value ?: DEFAULT_CONTEXT
        return model to context
    }

    /** Short summary shown under the task prompt on Android. */
    fun summary(prompt: String, agentId: String): String {
        if (prompt.isBlank()) return "Оценка токенов появится при вводе задачи."
        val input = estimateTokens(prompt)
        val budget = taskBudget(prompt)
        val (model, context) = contextWindow(agentId)
        val percent = if (context > 0) kotlin.math.round(budget * 1000.0 / context) / 10.0 else 0.0
        val parts = mutableListOf("~$input ток. на вход · ~$budget ток. на задачу")
        if (model.isNotBlank()) parts += "$model: ~$percent% контекста"
        parts += if (percent > 90) "не поместится — выберите харнес с большим контекстом" else "помещается"
        return parts.joinToString(" · ")
    }
}
