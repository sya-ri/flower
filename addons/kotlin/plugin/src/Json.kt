package dev.flower.kotlin

/**
 * Minimal JSON encoding for evidence files; null members are omitted.
 */
object Json {
    /**
     * A JSON object with members in insertion order.
     */
    class Obj(
        private val members: Map<String, Any?>,
    ) {
        override fun toString(): String = buildString { write(this, members) }
    }

    /**
     * Build an object, dropping null members.
     */
    fun obj(vararg members: Pair<String, Any?>): Obj = Obj(linkedMapOf(*members.filter { it.second != null }.toTypedArray()))

    private fun write(
        out: StringBuilder,
        value: Any?,
    ) {
        when (value) {
            null -> out.append("null")
            is Obj -> out.append(value.toString())
            is String -> string(out, value)
            is Boolean, is Int, is Long -> out.append(value.toString())
            is Number -> out.append(value.toDouble().let { if (it.isFinite()) it.toString() else "null" })
            is Map<*, *> -> {
                out.append('{')
                value.entries.filter { it.value != null }.forEachIndexed { index, (key, member) ->
                    if (index > 0) out.append(',')
                    string(out, key.toString())
                    out.append(':')
                    write(out, member)
                }
                out.append('}')
            }
            is Iterable<*> -> {
                out.append('[')
                value.forEachIndexed { index, item ->
                    if (index > 0) out.append(',')
                    write(out, item)
                }
                out.append(']')
            }
            else -> string(out, value.toString())
        }
    }

    private fun string(
        out: StringBuilder,
        value: String,
    ) {
        out.append('"')
        for (char in value) {
            when {
                char == '"' -> out.append("\\\"")
                char == '\\' -> out.append("\\\\")
                char == '\n' -> out.append("\\n")
                char == '\r' -> out.append("\\r")
                char == '\t' -> out.append("\\t")
                char < ' ' -> out.append("\\u%04x".format(char.code))
                else -> out.append(char)
            }
        }
        out.append('"')
    }
}
