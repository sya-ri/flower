@file:OptIn(org.jetbrains.kotlin.compiler.plugin.ExperimentalCompilerApi::class)

package dev.flower.kotlin

import org.jetbrains.kotlin.backend.common.extensions.IrGenerationExtension
import org.jetbrains.kotlin.backend.common.extensions.IrPluginContext
import org.jetbrains.kotlin.compiler.plugin.AbstractCliOption
import org.jetbrains.kotlin.compiler.plugin.CliOption
import org.jetbrains.kotlin.compiler.plugin.CommandLineProcessor
import org.jetbrains.kotlin.compiler.plugin.CompilerPluginRegistrar
import org.jetbrains.kotlin.config.CompilerConfiguration
import org.jetbrains.kotlin.config.CompilerConfigurationKey
import java.io.File

/**
 * Configuration keys read from `-P plugin:flower:<name>=<value>`.
 */
object FlowerKeys {
    /** Directory receiving one evidence file per compiled module. */
    val OUTPUT = CompilerConfigurationKey<String>("flower output directory")

    /** Directory that recorded source paths are made relative to. */
    val ROOT = CompilerConfigurationKey<String>("flower source root")
}

/**
 * Reads the plugin options passed by the build.
 */
class FlowerCommandLineProcessor : CommandLineProcessor {
    override val pluginId = "flower"

    override val pluginOptions =
        listOf(
            CliOption("output", "<directory>", "Directory receiving evidence files", required = true),
            CliOption("root", "<directory>", "Directory that source paths are relative to", required = false),
        )

    override fun processOption(
        option: AbstractCliOption,
        value: String,
        configuration: CompilerConfiguration,
    ) {
        when (option.optionName) {
            "output" -> configuration.put(FlowerKeys.OUTPUT, value)
            "root" -> configuration.put(FlowerKeys.ROOT, value)
        }
    }
}

/**
 * Registers the IR extension that records resolved declarations and calls.
 */
class FlowerRegistrar : CompilerPluginRegistrar() {
    override val pluginId = "flower"

    override val supportsK2 = true

    override fun ExtensionStorage.registerExtensions(configuration: CompilerConfiguration) {
        val output = configuration.get(FlowerKeys.OUTPUT) ?: return
        val root = configuration.get(FlowerKeys.ROOT)?.let(::File)
        IrGenerationExtension.registerExtension(FlowerExtension(File(output), root))
    }
}

/**
 * Writes the evidence of one module after the compiler has resolved it. Code generation is unchanged.
 */
class FlowerExtension(
    private val output: File,
    private val root: File?,
) : IrGenerationExtension {
    override fun generate(
        moduleFragment: org.jetbrains.kotlin.ir.declarations.IrModuleFragment,
        pluginContext: IrPluginContext,
    ) {
        val recorder = EvidenceRecorder(root)
        recorder.record(moduleFragment)
        output.mkdirs()
        val name =
            moduleFragment.name
                .asString()
                .trim('<', '>')
                .replace(Regex("[^A-Za-z0-9_.-]"), "_")
        File(output, "$name.json").writeText(recorder.json(moduleFragment.name.asString()))
    }
}
