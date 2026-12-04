package dev.flower.kotlin

import org.jetbrains.kotlin.ir.IrElement
import org.jetbrains.kotlin.ir.declarations.IrAnonymousInitializer
import org.jetbrains.kotlin.ir.declarations.IrClass
import org.jetbrains.kotlin.ir.declarations.IrConstructor
import org.jetbrains.kotlin.ir.declarations.IrDeclaration
import org.jetbrains.kotlin.ir.declarations.IrDeclarationOrigin
import org.jetbrains.kotlin.ir.declarations.IrDeclarationWithVisibility
import org.jetbrains.kotlin.ir.declarations.IrEnumEntry
import org.jetbrains.kotlin.ir.declarations.IrField
import org.jetbrains.kotlin.ir.declarations.IrFile
import org.jetbrains.kotlin.ir.declarations.IrFunction
import org.jetbrains.kotlin.ir.declarations.IrModuleFragment
import org.jetbrains.kotlin.ir.declarations.IrParameterKind
import org.jetbrains.kotlin.ir.declarations.IrProperty
import org.jetbrains.kotlin.ir.declarations.IrSimpleFunction
import org.jetbrains.kotlin.ir.declarations.IrTypeParameter
import org.jetbrains.kotlin.ir.declarations.IrValueParameter
import org.jetbrains.kotlin.ir.expressions.IrCall
import org.jetbrains.kotlin.ir.expressions.IrClassReference
import org.jetbrains.kotlin.ir.expressions.IrConst
import org.jetbrains.kotlin.ir.expressions.IrConstructorCall
import org.jetbrains.kotlin.ir.expressions.IrExpression
import org.jetbrains.kotlin.ir.expressions.IrFunctionExpression
import org.jetbrains.kotlin.ir.expressions.IrFunctionReference
import org.jetbrains.kotlin.ir.expressions.IrGetEnumValue
import org.jetbrains.kotlin.ir.expressions.IrGetField
import org.jetbrains.kotlin.ir.expressions.IrGetObjectValue
import org.jetbrains.kotlin.ir.expressions.IrGetValue
import org.jetbrains.kotlin.ir.expressions.IrMemberAccessExpression
import org.jetbrains.kotlin.ir.expressions.IrPropertyReference
import org.jetbrains.kotlin.ir.expressions.IrRichFunctionReference
import org.jetbrains.kotlin.ir.expressions.IrStringConcatenation
import org.jetbrains.kotlin.ir.expressions.IrTypeOperatorCall
import org.jetbrains.kotlin.ir.expressions.IrVararg
import org.jetbrains.kotlin.ir.types.IrSimpleType
import org.jetbrains.kotlin.ir.types.IrType
import org.jetbrains.kotlin.ir.types.IrTypeProjection
import org.jetbrains.kotlin.ir.types.classFqName
import org.jetbrains.kotlin.ir.util.kotlinFqName
import org.jetbrains.kotlin.ir.util.primaryConstructor
import org.jetbrains.kotlin.ir.util.parentClassOrNull
import org.jetbrains.kotlin.ir.visitors.IrVisitorVoid
import org.jetbrains.kotlin.ir.visitors.acceptChildrenVoid
import org.jetbrains.kotlin.ir.visitors.acceptVoid
import java.io.File
import java.security.MessageDigest
import java.util.IdentityHashMap

/**
 * Collects the declarations, calls, and classes of one module as resolved by the compiler.
 *
 * Every call keeps its source span, the declaration that contains it, and the declaration it resolves
 * to. Lambdas are recorded as declarations of their own with the call and parameter that receive them,
 * so a reader can follow builder DSLs without reimplementing Kotlin's resolution.
 */
class EvidenceRecorder(
    private val root: File?,
) {
    private val files = mutableListOf<Json.Obj>()
    private val classes = mutableListOf<Json.Obj>()
    private val declarations = mutableListOf<Json.Obj>()
    private val calls = mutableListOf<Json.Obj>()

    /** Lambdas waiting to be visited, with the call and parameter they are passed to. */
    private val lambdaOrigins = IdentityHashMap<IrFunction, Pair<Int, String>>()

    /** Identities given to visited functions, so nested lambdas can name their parent. */
    private val functionIds = IdentityHashMap<IrFunction, String>()

    private var file: IrFile? = null
    private var path = ""
    private var text = ""
    private var lineStarts = IntArray(0)

    /**
     * Visit every file of the module.
     */
    fun record(module: IrModuleFragment) {
        for (fragment in module.files) recordFile(fragment)
    }

    private fun recordFile(fragment: IrFile) {
        val source = File(fragment.fileEntry.name)
        if (!source.isFile) return
        file = fragment
        path = relative(source)
        text = source.readText()
        lineStarts =
            buildList {
                add(0)
                text.forEachIndexed { index, char -> if (char == '\n') add(index + 1) }
            }.toIntArray()
        files +=
            Json.obj(
                "path" to path,
                "sha256" to sha256(source.readBytes()),
                "package" to fragment.packageFqName.asString(),
            )
        val visitor = Visitor()
        fragment.acceptChildrenVoid(visitor)
    }

    private fun relative(source: File): String {
        val base = root ?: return source.absolutePath
        val absolute = source.canonicalFile
        val prefix = base.canonicalFile
        return if (absolute.path.startsWith(prefix.path + File.separator)) {
            absolute.relativeTo(prefix).invariantSeparatorsPath
        } else {
            absolute.invariantSeparatorsPath
        }
    }

    /**
     * Source span of an element as one-based lines and UTF-16 columns.
     */
    private fun span(element: IrElement): List<Pair<String, Any?>> {
        if (element.startOffset < 0 || element.endOffset < 0) return emptyList()
        val (line, column) = position(element.startOffset)
        val (endLine, endColumn) = position(element.endOffset)
        return listOf("line" to line, "column" to column, "endLine" to endLine, "endColumn" to endColumn)
    }

    private fun position(offset: Int): Pair<Int, Int> {
        var low = 0
        var high = lineStarts.size - 1
        while (low < high) {
            val middle = (low + high + 1) / 2
            if (lineStarts[middle] <= offset) low = middle else high = middle - 1
        }
        return (low + 1) to (offset - lineStarts[low] + 1)
    }

    private inner class Visitor : IrVisitorVoid() {
        /** Innermost declaration owning the calls being visited. */
        private val owners = ArrayDeque<String>()

        override fun visitElement(element: IrElement) {
            element.acceptChildrenVoid(this)
        }

        override fun visitClass(declaration: IrClass) {
            val id = declaration.kotlinFqName.asString().ifEmpty { "${ownerOrFile()}\$object@${declaration.startOffset}" }
            classes +=
                Json.obj(
                    "id" to id,
                    "name" to declaration.name.asString(),
                    "kind" to declaration.kind.name,
                    "file" to path,
                    *span(declaration).toTypedArray(),
                    "supertypes" to declaration.superTypes.mapNotNull { it.classFqName?.asString() },
                    "annotations" to annotations(declaration),
                    "companion" to declaration.isCompanion,
                    "properties" to
                        declaration.declarations.filterIsInstance<IrProperty>().filter { !it.isFakeOverride }.map { property ->
                            Json.obj(
                                "id" to propertyId(property),
                                "name" to property.name.asString(),
                                "type" to (property.getter?.returnType ?: property.backingField?.type)?.let(::renderWithArguments),
                                "visibility" to property.visibility.name,
                                "overrides" to property.overriddenSymbols.map { propertyId(it.owner) },
                            )
                        },
                )
            declaration.acceptChildrenVoid(this)
        }

        override fun visitAnonymousInitializer(declaration: IrAnonymousInitializer) {
            val owner = declaration.parentClassOrNull?.kotlinFqName?.asString() ?: path
            val id = "$owner.<init>@${declaration.startOffset}"
            declarations +=
                Json.obj(
                    "id" to id,
                    "name" to "init",
                    "kind" to "initializer",
                    "owner" to owner,
                    "block" to true,
                    "generated" to generated(declaration),
                    "file" to path,
                    *span(declaration).toTypedArray(),
                )
            within(id) { declaration.acceptChildrenVoid(this) }
        }

        override fun visitField(declaration: IrField) {
            val initializer = declaration.initializer ?: return
            val property = declaration.correspondingPropertySymbol?.owner
            val owner = declaration.parentClassOrNull?.kotlinFqName?.asString()
            val name = property?.name?.asString() ?: declaration.name.asString()
            val id = "${owner ?: declaration.parentFqName()}.$name.<init>"
            declarations +=
                Json.obj(
                    "id" to id,
                    "name" to name,
                    "kind" to "initializer",
                    "owner" to owner,
                    "generated" to generated(declaration),
                    "property" to property?.let(::propertyId),
                    "overriddenProperties" to property?.overriddenSymbols?.map { propertyId(it.owner) },
                    "value" to constant(initializer.expression),
                    "file" to path,
                    *span(declaration).toTypedArray(),
                )
            within(id) { initializer.acceptChildrenVoid(this) }
        }

        override fun visitProperty(declaration: IrProperty) {
            declaration.acceptChildrenVoid(this)
        }

        override fun visitFunction(declaration: IrFunction) {
            if (declaration is IrSimpleFunction && declaration.isFakeOverride) return
            val origin = lambdaOrigins.remove(declaration)
            val lambda = origin != null || declaration.origin == IrDeclarationOrigin.LOCAL_FUNCTION_FOR_LAMBDA
            val id =
                if (lambda) {
                    "${ownerOrFile()}\$lambda@${declaration.startOffset}"
                } else if (owners.isNotEmpty()) {
                    "${owners.last()}\$${declaration.name.asString()}@${declaration.startOffset}"
                } else {
                    signature(declaration)
                }
            functionIds[declaration] = id
            val accessor = (declaration as? IrSimpleFunction)?.correspondingPropertySymbol?.owner
            if (accessor != null && declaration.origin == IrDeclarationOrigin.DEFAULT_PROPERTY_ACCESSOR) return
            val owner = declaration.parentClassOrNull?.kotlinFqName?.asString()
            declarations +=
                Json.obj(
                    "id" to id,
                    "name" to (accessor?.name?.asString() ?: declaration.name.asString()),
                    "kind" to
                        when {
                            lambda -> "lambda"
                            declaration is IrConstructor -> "constructor"
                            accessor != null && declaration.name.asString().startsWith("<set-") -> "setter"
                            accessor != null -> "getter"
                            else -> "function"
                        },
                    "owner" to owner,
                    "property" to accessor?.let(::propertyId),
                    "overriddenProperties" to accessor?.overriddenSymbols?.map { propertyId(it.owner) },
                    "parent" to if (lambda || owners.isNotEmpty()) owners.lastOrNull() else null,
                    "call" to origin?.first,
                    "parameter" to origin?.second,
                    "receiver" to
                        declaration.parameters
                            .firstOrNull { it.kind == IrParameterKind.ExtensionReceiver }
                            ?.type
                            ?.let(::render),
                    "abstract" to ((declaration as? IrSimpleFunction)?.body == null && declaration !is IrConstructor),
                    "visibility" to (declaration as? IrDeclarationWithVisibility)?.visibility?.name,
                    "overrides" to
                        (declaration as? IrSimpleFunction)
                            ?.overriddenSymbols
                            ?.map { resolved(it.owner).let(::signature) }
                            .orEmpty(),
                    "annotations" to annotations(declaration),
                    "generated" to generated(declaration),
                    "returns" to renderWithArguments(declaration.returnType),
                    "file" to path,
                    *span(declaration).toTypedArray(),
                )
            within(id) { declaration.acceptChildrenVoid(this) }
        }

        override fun visitCall(expression: IrCall) {
            val target = resolved(expression.symbol.owner)
            val fqName = target.kotlinFqName.asString()
            if (fqName.startsWith("kotlin.internal.ir.")) {
                expression.acceptChildrenVoid(this)
                return
            }
            val property = (target as? IrSimpleFunction)?.correspondingPropertySymbol?.owner
            val kind =
                when {
                    property != null && target.name.asString().startsWith("<set-") -> "set"
                    property != null -> "get"
                    else -> "call"
                }
            access(expression, target, kind, property)
            expression.acceptChildrenVoid(this)
        }

        override fun visitEnumEntry(declaration: IrEnumEntry) {
            val owner = declaration.parentClassOrNull?.kotlinFqName?.asString() ?: path
            val id = enumEntryId(declaration)
            declarations +=
                Json.obj(
                    "id" to id,
                    "name" to declaration.name.asString(),
                    "kind" to "initializer",
                    "owner" to owner,
                    "enumEntry" to true,
                    "file" to path,
                    *span(declaration).toTypedArray(),
                )
            // The arguments an entry passes to the enum's constructor run when the enum loads.
            within(id) { declaration.initializerExpression?.acceptChildrenVoid(this) }
            declaration.correspondingClass?.acceptVoid(this)
        }

        override fun visitGetEnumValue(expression: IrGetEnumValue) {
            if (owners.isNotEmpty())
                calls +=
                    Json.obj(
                        "id" to calls.size,
                        "from" to owners.last(),
                        "target" to enumEntryId(expression.symbol.owner),
                        "name" to expression.symbol.owner.name.asString(),
                        "kind" to "get",
                        "file" to path,
                        *span(expression).toTypedArray(),
                    )
            expression.acceptChildrenVoid(this)
        }

        override fun visitGetObjectValue(expression: IrGetObjectValue) {
            // Using an object constructs it the first time.
            expression.symbol.owner.primaryConstructor?.let { reference(expression, it) }
            expression.acceptChildrenVoid(this)
        }

        override fun visitConstructorCall(expression: IrConstructorCall) {
            access(expression, expression.symbol.owner, "constructor", null)
            expression.acceptChildrenVoid(this)
        }

        override fun visitFunctionReference(expression: IrFunctionReference) {
            val target = expression.symbol.owner
            access(expression, if (target is IrSimpleFunction) resolved(target) else target, "reference", null)
            expression.acceptChildrenVoid(this)
        }

        override fun visitRichFunctionReference(expression: IrRichFunctionReference) {
            val target = expression.reflectionTargetSymbol?.owner
            if (target is IrFunction) {
                // A callable reference such as `::name` runs the function it names. The adapter the
                // compiler generates around it is not a declaration of its own.
                reference(expression, target)
                expression.boundValues.forEach { it.acceptVoid(this) }
                return
            }
            expression.acceptChildrenVoid(this)
        }

        override fun visitPropertyReference(expression: IrPropertyReference) {
            val getter = expression.getter?.owner
            if (getter != null) access(expression, resolved(getter), "reference", expression.symbol.owner)
            expression.acceptChildrenVoid(this)
        }

        override fun visitGetField(expression: IrGetField) {
            val property = expression.symbol.owner.correspondingPropertySymbol?.owner
            if (property != null && owners.isNotEmpty()) {
                calls +=
                    Json.obj(
                        "id" to calls.size,
                        "from" to owners.last(),
                        "target" to "${propertyId(property)}.<field>",
                        "name" to propertyId(property),
                        "kind" to "field",
                        "property" to propertyId(property),
                        "file" to path,
                        *span(expression).toTypedArray(),
                    )
            }
            expression.acceptChildrenVoid(this)
        }

        private fun reference(
            expression: IrElement,
            target: IrFunction,
        ) {
            if (owners.isEmpty()) return
            calls +=
                Json.obj(
                    "id" to calls.size,
                    "from" to owners.last(),
                    "target" to (functionIds[target] ?: signature(target)),
                    "name" to target.kotlinFqName.asString(),
                    "owner" to target.parentClassOrNull?.kotlinFqName?.asString(),
                    "kind" to "reference",
                    "file" to path,
                    *span(expression).toTypedArray(),
                )
        }

        private fun access(
            expression: IrMemberAccessExpression<*>,
            target: IrFunction,
            kind: String,
            property: IrProperty?,
        ) {
            if (owners.isEmpty()) return
            val id = calls.size
            val parameters = target.parameters
            val arguments =
                expression.arguments.mapIndexedNotNull { index, argument ->
                    val parameter = parameters.getOrNull(index) ?: return@mapIndexedNotNull null
                    if (argument == null) return@mapIndexedNotNull null
                    val lambda = lambdaOf(argument)
                    if (lambda != null) lambdaOrigins[lambda] = id to parameter.name.asString()
                    Json.obj(
                        "name" to parameter.name.asString(),
                        "kind" to parameter.kind.name,
                        "type" to render(argument.type),
                        "value" to constant(argument),
                        "lambda" to (lambda != null),
                        "references" to referenced(argument),
                        "parameter" to parameterOf(argument),
                        "template" to template(argument),
                    )
                }
            calls +=
                Json.obj(
                    "id" to id,
                    "from" to owners.last(),
                    "target" to (functionIds[target] ?: signature(target)),
                    "name" to (property?.let(::propertyId) ?: target.kotlinFqName.asString()),
                    "owner" to target.parentClassOrNull?.kotlinFqName?.asString(),
                    "package" to target.packageName(),
                    "kind" to kind,
                    "property" to property?.let(::propertyId),
                    "external" to (target.fileOrNull() == null),
                    "targetFile" to target.fileOrNull()?.let { relative(File(it.fileEntry.name)) },
                    "type" to render(expression.type),
                    "typeArguments" to expression.typeArguments.map { it?.let(::render) ?: "?" },
                    "arguments" to arguments,
                    "file" to path,
                    *span(expression).toTypedArray(),
                )
        }

        private fun ownerOrFile(): String = owners.lastOrNull() ?: path

        private inline fun within(
            id: String,
            visit: () -> Unit,
        ) {
            owners.addLast(id)
            try {
                visit()
            } finally {
                owners.removeLast()
            }
        }
    }

    /**
     * Whether the compiler or a compiler plugin wrote a declaration, as it does for delegated
     * members, data class and enum members, and serializers; null when the source declares it.
     */
    private fun generated(declaration: IrDeclaration): Boolean? =
        (
            declaration.origin == IrDeclarationOrigin.DELEGATED_MEMBER ||
                declaration.origin == IrDeclarationOrigin.DELEGATE ||
                declaration.origin == IrDeclarationOrigin.GENERATED_DATA_CLASS_MEMBER ||
                declaration.origin == IrDeclarationOrigin.ENUM_CLASS_SPECIAL_MEMBER ||
                declaration.origin is IrDeclarationOrigin.GeneratedByPlugin ||
                (declaration.parent as? IrDeclaration)?.let { generated(it) } == true
        ).takeIf { it }

    /**
     * The function expression an argument passes, looking through SAM conversions.
     */
    private fun lambdaOf(argument: IrExpression): IrFunction? =
        when (argument) {
            is IrFunctionExpression -> argument.function
            is IrTypeOperatorCall -> lambdaOf(argument.argument)
            is IrRichFunctionReference -> argument.invokeFunction.takeIf { argument.reflectionTargetSymbol == null }
            else -> null
        }

    /**
     * Declarations an argument reads directly, such as a property passed by name.
     */
    private fun referenced(argument: IrExpression): List<String> =
        when (argument) {
            is IrCall ->
                argument.symbol.owner.correspondingPropertySymbol
                    ?.owner
                    ?.let { listOf(propertyId(it)) }
                    .orEmpty()
            is IrGetField -> argument.symbol.owner.correspondingPropertySymbol?.owner?.let { listOf(propertyId(it)) }.orEmpty()
            is IrGetEnumValue -> listOf(argument.symbol.owner.kotlinFqNameOrEmpty())
            is IrTypeOperatorCall -> referenced(argument.argument)
            else -> emptyList()
        }

    /**
     * Name of the enclosing function's parameter that an argument passes on unchanged.
     */
    private fun parameterOf(expression: IrExpression): String? {
        val parameter = (expression as? IrGetValue)?.symbol?.owner as? IrValueParameter ?: return null
        return parameter.name.asString().takeIf { parameter.kind == IrParameterKind.Regular }
    }

    /**
     * Parts of a string template whose value is not known at compile time: literal text, a
     * parameter of the enclosing function, or any other expression.
     */
    private fun template(expression: IrExpression): List<Json.Obj>? {
        val concatenation =
            when (expression) {
                is IrStringConcatenation -> expression
                is IrTypeOperatorCall -> return template(expression.argument)
                else -> return null
            }
        if (constant(concatenation) != null) return null
        return concatenation.arguments.map { part ->
            val text = constant(part)
            val parameter = parameterOf(part)
            when {
                text != null -> Json.obj("text" to text.toString())
                parameter != null -> Json.obj("parameter" to parameter)
                else -> Json.obj("dynamic" to true)
            }
        }
    }

    /**
     * Compile-time string value of an expression, following string templates and `const val`s.
     */
    private fun constant(expression: IrExpression): Any? =
        when (expression) {
            is IrConst -> expression.value?.let { if (it is String || it is Number || it is Boolean) it else it.toString() }
            is IrStringConcatenation -> {
                val parts = expression.arguments.map { constant(it) }
                if (parts.all { it != null }) parts.joinToString("") else null
            }
            is IrCall -> {
                val property = expression.symbol.owner.correspondingPropertySymbol?.owner
                if (property != null && property.isConst) {
                    (property.backingField?.initializer?.expression as? IrConst)?.value
                } else {
                    null
                }
            }
            is IrGetField -> (expression.symbol.owner.initializer?.expression as? IrConst)?.takeIf { expression.symbol.owner.isFinal }?.value
            is IrTypeOperatorCall -> constant(expression.argument)
            is IrClassReference -> expression.classType.classFqName?.asString()
            is IrGetEnumValue -> expression.symbol.owner.kotlinFqNameOrEmpty()
            is IrVararg -> expression.elements.map { (it as? IrExpression)?.let(::constant) }
            else -> null
        }

    private fun annotations(declaration: IrDeclaration): List<Json.Obj> =
        declaration.annotations.map { annotation ->
            val parameters = annotation.symbol.owner.parameters
            Json.obj(
                "type" to annotation.type.classFqName?.asString(),
                "arguments" to
                    Json.Obj(
                        annotation.arguments
                            .mapIndexedNotNull { index, argument ->
                                val name = parameters.getOrNull(index)?.name?.asString() ?: return@mapIndexedNotNull null
                                argument?.let { name to constant(it) }
                            }.toMap(),
                    ),
            )
        }

    fun json(module: String): String =
        Json.obj(
            "schema" to "flower-kotlin-ir/1",
            "module" to module,
            "files" to files,
            "classes" to classes,
            "declarations" to declarations,
            "calls" to calls,
        ).toString()
}

/**
 * The declaration a fake override stands for.
 */
fun resolved(function: IrFunction): IrFunction {
    var current = function
    while (current is IrSimpleFunction && current.isFakeOverride) {
        current = current.overriddenSymbols.firstOrNull()?.owner ?: break
    }
    return current
}

/**
 * Stable identity of a function across modules: its name with the types of its receivers and parameters.
 */
fun signature(function: IrFunction): String {
    val parameters =
        function.parameters
            .filter { it.kind != IrParameterKind.DispatchReceiver }
            .joinToString(",") { (if (it.kind == IrParameterKind.ExtensionReceiver) "^" else "") + render(it.type) }
    return "${function.kotlinFqNameOrEmpty()}($parameters)"
}

/**
 * Qualified name of a property.
 */
fun propertyId(property: IrProperty): String = property.kotlinFqNameOrEmpty()

/**
 * Identity of an enum entry's initializer.
 */
fun enumEntryId(entry: IrEnumEntry): String =
    "${entry.parentClassOrNull?.kotlinFqName?.asString() ?: ""}.${entry.name.asString()}.<init>"

/**
 * Qualified name of a type with its type arguments, such as `kotlin.collections.List<example.Item>`;
 * a star projection is `*`.
 */
fun renderWithArguments(type: IrType): String {
    val arguments = (type as? IrSimpleType)?.arguments.orEmpty()
    if (arguments.isEmpty()) return render(type)
    return render(type) + arguments.joinToString(",", "<", ">") { argument ->
        (argument as? IrTypeProjection)?.type?.let(::renderWithArguments) ?: "*"
    }
}

/**
 * Qualified class name of a type, or the name of a type parameter.
 */
fun render(type: IrType): String {
    type.classFqName?.let { return it.asString() }
    val classifier = (type as? IrSimpleType)?.classifier?.owner
    return (classifier as? IrTypeParameter)?.name?.asString() ?: "?"
}

private fun IrDeclaration.kotlinFqNameOrEmpty(): String =
    runCatching {
        when (this) {
            is IrFunction -> kotlinFqName.asString()
            is IrClass -> kotlinFqName.asString()
            is IrProperty -> {
                val parent = parent
                val base =
                    when (parent) {
                        is IrClass -> parent.kotlinFqName.asString()
                        is IrFile -> parent.packageFqName.asString()
                        else -> ""
                    }
                if (base.isEmpty()) name.asString() else "$base.${name.asString()}"
            }
            is org.jetbrains.kotlin.ir.declarations.IrEnumEntry -> "${parentClassOrNull?.kotlinFqName?.asString()}.${name.asString()}"
            else -> ""
        }
    }.getOrDefault("")

private fun IrDeclaration.parentFqName(): String =
    when (val parent = parent) {
        is IrClass -> parent.kotlinFqName.asString()
        is IrFile -> parent.packageFqName.asString()
        else -> ""
    }

private fun IrFunction.packageName(): String? {
    var parent: Any? = this.parent
    while (parent != null) {
        if (parent is IrFile) return parent.packageFqName.asString()
        if (parent is org.jetbrains.kotlin.ir.declarations.IrExternalPackageFragment) return parent.packageFqName.asString()
        parent = (parent as? IrDeclaration)?.parent
    }
    return null
}

private fun IrFunction.fileOrNull(): IrFile? {
    var parent: Any? = this.parent
    while (parent != null) {
        if (parent is IrFile) return parent
        parent = (parent as? IrDeclaration)?.parent
    }
    return null
}

private fun sha256(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
