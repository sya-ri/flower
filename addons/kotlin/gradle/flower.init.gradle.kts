// Record compiler-resolved evidence for FLOWer while a Gradle build compiles Kotlin.
//
//   ./gradlew -I flower.init.gradle.kts -Pflower.plugin=/path/flower-kotlin-plugin.jar \
//     -Pflower.output=/path/evidence :app:compileKotlin --rerun-tasks
//
// Each Kotlin compile task writes one file per module under `flower.output`. The compiled
// classes are unchanged; rerun the tasks so every module is compiled again.
allprojects {
    val plugin = providers.gradleProperty("flower.plugin").orNull ?: return@allprojects
    val output = providers.gradleProperty("flower.output").orNull ?: return@allprojects
    val root = rootDir.absolutePath
    tasks.matching { it.name.startsWith("compile") && it.name.contains("Kotlin") }.configureEach {
        val task = this
        val options = task.javaClass.methods.firstOrNull { it.name == "getCompilerOptions" } ?: return@configureEach
        @Suppress("UNCHECKED_CAST")
        val arguments =
            options.invoke(task).let { compilerOptions ->
                compilerOptions.javaClass.methods.first { it.name == "getFreeCompilerArgs" }.invoke(compilerOptions)
            } as org.gradle.api.provider.ListProperty<String>
        val directory = "$output/${path.trim(':').replace(':', '_')}-${task.name}"
        arguments.addAll(
            "-Xplugin=$plugin",
            "-P",
            "plugin:flower:output=$directory",
            "-P",
            "plugin:flower:root=$root",
        )
    }
}
