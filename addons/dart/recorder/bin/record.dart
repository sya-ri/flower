// Records the declarations and calls the Dart analyzer resolves for a project, as JSON evidence
// that the FLOWer Dart add-on reads. It analyzes the sources with the project's own package
// configuration and never runs the project's code or build.
//
// Usage: dart run bin/record.dart --root <project root> --out <evidence.json> [--include <dir>]...
import 'dart:convert';
import 'dart:io';

import 'package:analyzer/dart/analysis/analysis_context.dart';
import 'package:analyzer/dart/analysis/analysis_context_collection.dart';
import 'package:analyzer/dart/analysis/results.dart';
import 'package:analyzer/dart/ast/ast.dart';
import 'package:analyzer/dart/ast/visitor.dart';
import 'package:analyzer/dart/constant/value.dart';
import 'package:analyzer/dart/element/element.dart';
import 'package:analyzer/dart/element/type.dart';
import 'package:crypto/crypto.dart';

/// Nesting limit for rendered constant values, which keeps recursive structures finite.
const constantDepth = 40;

/// Longest guard text recorded before it is shortened with an ellipsis.
const conditionLength = 160;

/// Members of `dart:core` and `dart:collection` that run the closure they receive for each
/// element, such as `map`, `forEach`, or `List.generate`.
const iteratingCore = {
  'any',
  'every',
  'expand',
  'firstWhere',
  'fold',
  'forEach',
  'generate',
  'indexWhere',
  'lastIndexWhere',
  'lastWhere',
  'map',
  'reduce',
  'removeWhere',
  'replaceAllMapped',
  'retainWhere',
  'singleWhere',
  'skipWhile',
  'sort',
  'splitMapJoin',
  'takeWhile',
  'updateAll',
  'where',
};

/// Members of `dart:async` that run the closure they receive repeatedly.
const iteratingAsync = {'doWhile', 'forEach'};

/// Extensions of `package:collection` that run the closure they receive for each element.
const iteratingCollection = {
  'anyIndexed',
  'everyIndexed',
  'expandIndexed',
  'firstWhereIndexedOrNull',
  'firstWhereOrNull',
  'foldIndexed',
  'forEachIndexed',
  'forEachIndexedWhile',
  'forEachWhile',
  'groupBy',
  'groupFoldBy',
  'groupListsBy',
  'groupSetsBy',
  'lastWhereIndexedOrNull',
  'lastWhereOrNull',
  'mapIndexed',
  'maxBy',
  'minBy',
  'none',
  'reduceIndexed',
  'singleWhereIndexedOrNull',
  'singleWhereOrNull',
  'sortBy',
  'sortByCompare',
  'sortedBy',
  'sortedByCompare',
  'splitAfterIndexed',
  'splitBeforeIndexed',
  'splitBetweenIndexed',
  'whereIndexed',
  'whereNot',
  'whereNotIndexed',
};

/// Parameters that run the closure they receive once for each item, as a lazily built list's
/// `itemBuilder` does, whichever widget library declares them.
const itemBuilderParameters = {'itemBuilder', 'separatorBuilder'};

/// Whether a member's parameter runs the closure it receives for each item: an `itemBuilder` or
/// `separatorBuilder`, or the builder of Flutter's `SliverChildBuilderDelegate`.
bool buildsEachItem(Element? target, String parameter) {
  if (itemBuilderParameters.contains(parameter)) return true;
  final owner = target?.enclosingElement;
  return parameter == 'builder' &&
      owner?.name == 'SliverChildBuilderDelegate' &&
      (target?.library?.uri.toString() ?? '').startsWith('package:flutter/');
}

/// Whether a member runs the closure it receives for each element or repeatedly.
bool iterates(Element? target) {
  final name = target?.name;
  final library = target?.library?.uri.toString() ?? '';
  if (name == null) return false;
  if (library == 'dart:core' || library == 'dart:collection')
    return iteratingCore.contains(name);
  if (library == 'dart:async') return iteratingAsync.contains(name);
  return library.startsWith('package:collection/') &&
      iteratingCollection.contains(name);
}

Future<void> main(List<String> args) async {
  String? root;
  String? out;
  final includes = <String>[];
  for (var index = 0; index < args.length; index++) {
    final value = index + 1 < args.length ? args[index + 1] : null;
    switch (args[index]) {
      case '--root':
        root = value;
        index++;
      case '--out':
        out = value;
        index++;
      case '--include':
        if (value != null) includes.add(value);
        index++;
      default:
        stderr.writeln('Unknown argument: ${args[index]}');
        exit(64);
    }
  }
  if (root == null || out == null) {
    stderr.writeln(
      'Usage: record.dart --root <project root> --out <evidence.json> [--include <dir>]...',
    );
    exit(64);
  }
  final base = Directory(root).absolute.path;
  projectRoot = base;
  final included = [
    for (final path in includes.isEmpty ? ['.'] : includes)
      Directory('$base/$path').absolute.uri
          .normalizePath()
          .toFilePath()
          .replaceFirst(RegExp(r'/$'), ''),
  ];
  final collection = AnalysisContextCollection(includedPaths: included);
  final recorder = Recorder(base);
  // Every Dart file below the included directories, including generated code that the project's
  // analysis options exclude from linting: it still runs and holds framework wiring.
  final files = <String>{
    for (final directory in included)
      for (final entity in Directory(
        directory,
      ).listSync(recursive: true, followLinks: false))
        if (entity is File &&
            entity.path.endsWith('.dart') &&
            !entity.path.contains('/.dart_tool/') &&
            !entity.path.contains('/build/'))
          entity.absolute.uri.normalizePath().toFilePath(),
  }.toList()..sort();
  for (final path in files) {
    final context = collection.contexts
        .where(
          (context) => path.startsWith('${context.contextRoot.root.path}/'),
        )
        .fold<AnalysisContext?>(
          null,
          (best, context) =>
              best == null ||
                  context.contextRoot.root.path.length >
                      best.contextRoot.root.path.length
              ? context
              : best,
        );
    if (context == null) continue;
    final result = await context.currentSession.getResolvedUnit(path);
    if (result is ResolvedUnitResult) recorder.record(result);
  }
  await File(out).writeAsString(jsonEncode(recorder.toJson()));
}

/// Collects evidence across every resolved file of one run.
class Recorder {
  Recorder(this.base);

  /// Absolute project root that recorded paths are relative to.
  final String base;
  final files = <Map<String, Object?>>[];
  final classes = <Map<String, Object?>>[];
  final declarations = <Map<String, Object?>>[];
  final calls = <Map<String, Object?>>[];

  /// Paths of the files being recorded, so calls into them are not external.
  final recorded = <String>{};

  void record(ResolvedUnitResult result) {
    final path = result.path;
    recorded.add(path);
    files.add({
      'path': relative(path),
      'sha256': sha256.convert(File(path).readAsBytesSync()).toString(),
      'library': libraryId(result.libraryElement),
      if (generated(result.content)) 'generated': true,
    });
    final visitor = _Visitor(this, result);
    result.unit.accept(visitor);
    visitor.resolveArguments();
  }

  /// Whether a file says a code generator wrote it, as build_runner output does in its first
  /// lines (`// GENERATED CODE - DO NOT MODIFY BY HAND`).
  static bool generated(String content) => RegExp(
    r'generated code|do not (?:modify|edit)|@generated',
    caseSensitive: false,
  ).hasMatch(content.split('\n').take(5).join('\n'));

  /// A path relative to the project root, or absolute when it lies outside.
  String relative(String path) =>
      path.startsWith('$base/') ? path.substring(base.length + 1) : path;

  Map<String, Object?> toJson() => {
    'schema': 'flower-dart/1',
    'files': files,
    'classes': classes,
    'declarations': declarations,
    // Calls into files outside this run are external.
    'calls': [
      for (final call in calls)
        {
          for (final MapEntry(:key, :value) in call.entries)
            if (key != 'targetPath') key: value,
          if (!recorded.contains(call['targetPath'])) 'external': true,
        },
    ],
  };
}

/// Absolute project root that recorded paths are relative to, set once from `--root`.
var projectRoot = '';

/// The URI that identifies a library. A library outside every package, such as a test file, has
/// only a `file:` URI, so it is identified by its path below the project root instead, which stays
/// the same wherever the project is checked out.
String libraryId(LibraryElement? library) {
  final uri = library?.uri;
  if (uri == null) return '';
  if (uri.isScheme('file')) {
    final path = uri.toFilePath();
    if (path.startsWith('$projectRoot/'))
      return path.substring(projectRoot.length + 1);
  }
  return uri.toString();
}

/// Identity of an element shared by its declaration and every call to it.
String? identity(Element? element) {
  if (element == null) return null;
  var current = element.baseElement;
  if (current is PropertyAccessorElement && current.isOriginVariable) {
    // A field or top-level variable without explicit accessors is identified by the variable.
    final variable = current.variable;
    final owner = identity(variable.enclosingElement);
    return '${current is SetterElement ? 'set' : 'get'}:${owner ?? ''}.${variable.name ?? ''}';
  }
  final library = libraryId(current.library);
  final name = current.name ?? '';
  final enclosing = current.enclosingElement;
  final prefix = switch (current) {
    ConstructorElement() => 'new:',
    GetterElement() => 'get:',
    SetterElement() => 'set:',
    _ => '',
  };
  if (current is LibraryElement) return library;
  if (enclosing is InstanceElement)
    return '$prefix${identity(enclosing)}.$name';
  if (enclosing is ExecutableElement || current is LocalFunctionElement) {
    // Local declarations are told apart by where they start.
    return '${identity(enclosing)}@${current.firstFragment.offset}';
  }
  return '$prefix$library#$name';
}

class _Visitor extends GeneralizingAstVisitor<void> {
  _Visitor(this.recorder, this.result);

  final Recorder recorder;
  final ResolvedUnitResult result;

  /// Identities of the enclosing declarations, innermost last.
  final stack = <String>[];

  /// Arguments of the call being visited, by expression, so closures know their receiving call.
  final receivers = <Expression, (int, String)>{};

  /// Initializers of final local variables, so an argument reading one stands for its value.
  final localInitializers = <Element, Expression>{};

  /// Guards around the code being visited inside its declaration, outermost first.
  var guards = <Map<String, Object?>>[];

  /// The `loop` guard of a recorded call that runs the closures it receives for each element.
  final loops = <int, Map<String, Object?>>{};

  /// Recorded calls by position, with their targets, for closures to look up the parameter they
  /// are passed to.
  final targets = <int, (Element?, AstNode)>{};

  /// Calls by the expression recorded for them, and arguments waiting for the calls they hold.
  final callsByNode = <AstNode, int>{};
  final pendingArguments = <(Map<String, Object?>, AstNode)>[];

  /// Point arguments that are calls at those calls, once the unit's calls are recorded.
  void resolveArguments() {
    for (final (argument, node) in pendingArguments) {
      if (callsByNode[node] case final index?) argument['call'] = index;
    }
    pendingArguments.clear();
  }

  Map<String, Object?> span(AstNode node, [int? offset, int? until]) {
    final start = result.lineInfo.getLocation(offset ?? node.offset);
    final end = result.lineInfo.getLocation(until ?? node.end);
    return {
      'file': recorder.relative(result.path),
      'line': start.lineNumber,
      'column': start.columnNumber,
      'endLine': end.lineNumber,
      'endColumn': end.columnNumber,
    };
  }

  /// Enter a declaration while visiting its children. Guards outside it do not hold inside it.
  void enter(String id, AstNode node) {
    final outer = guards;
    guards = [];
    stack.add(id);
    node.visitChildren(this);
    stack.removeLast();
    guards = outer;
  }

  /// Source text between two offsets on one line, shortened when long.
  (String, bool)? sourceText(int start, int end) {
    if (start < 0 || end > result.content.length || start >= end) return null;
    final whole = result.content
        .substring(start, end)
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
    if (whole.isEmpty) return null;
    return whole.length > conditionLength
        ? ('${whole.substring(0, conditionLength - 1)}…', true)
        : (whole, false);
  }

  /// A branch, loop, or catch block at a span, with the source text it tests when it tests one.
  Map<String, Object?> guard(
    AstNode node,
    String branch, {
    bool tested = true,
    int? start,
    int? end,
  }) {
    final from = start ?? node.offset;
    final until = end ?? node.end;
    final text = tested ? sourceText(from, until) : null;
    return {
      ...span(node, from, until),
      'branch': branch,
      if (text != null) 'expression': text.$1,
      if (text != null && text.$2) 'expressionTruncated': true,
    };
  }

  /// Visit a node with one more guard around it.
  void guarded(Map<String, Object?> guard, AstNode? node) {
    if (node == null) return;
    final outer = guards;
    guards = [...outer, guard];
    node.accept(this);
    guards = outer;
  }

  /// Visit a block's statements in order. A statement that leaves the block when a test holds,
  /// such as `if (test) return;` or `value ?? (throw …)`, guards the statements after it with an
  /// `after-exit` guard, since they run only when the block was not left.
  void statements(List<Statement> statements) {
    final outer = guards;
    for (final statement in statements) {
      statement.accept(this);
      if (earlyExit(statement) case final exit?) guards = [...guards, exit];
    }
    guards = outer;
  }

  /// The `after-exit` guard a statement adds when it leaves the block on a test: an `if` whose
  /// branch leaves while its `else` does not, or a variable initialized with `value ?? (throw …)`.
  Map<String, Object?>? earlyExit(Statement statement) {
    switch (statement) {
      case IfStatement(:final leftParenthesis, :final rightParenthesis)
          when exits(statement.thenStatement) &&
              !exits(statement.elseStatement):
        return guard(
          statement.expression,
          'after-exit',
          start: leftParenthesis.end,
          end: rightParenthesis.offset,
        );
      case VariableDeclarationStatement(:final variables):
        for (final variable in variables.variables) {
          if (unwrap(variable.initializer) case BinaryExpression(
            :final operator,
            :final leftOperand,
            :final rightOperand,
          ) when operator.lexeme == '??' && exits(rightOperand))
            return guard(leftOperand, 'after-exit');
        }
      case ExpressionStatement(:final expression):
        if (unwrap(expression) case BinaryExpression(
          :final operator,
          :final leftOperand,
          :final rightOperand,
        ) when operator.lexeme == '??' && exits(rightOperand))
          return guard(leftOperand, 'after-exit');
      default:
    }
    return null;
  }

  /// An expression without the parentheses around it.
  Expression? unwrap(Expression? expression) {
    var current = expression;
    while (current is ParenthesizedExpression) current = current.expression;
    return current;
  }

  /// Whether running a statement or expression always leaves the enclosing block: a `return`,
  /// `throw`, `rethrow`, `break`, or `continue`, a call of a function returning `Never`, or a
  /// block ending in one.
  bool exits(AstNode? node) => switch (node) {
    ReturnStatement() || BreakStatement() || ContinueStatement() => true,
    Block(:final statements) => exits(statements.lastOrNull),
    ExpressionStatement(:final expression) => exits(expression),
    ThrowExpression() || RethrowExpression() => true,
    ParenthesizedExpression(:final expression) => exits(expression),
    Expression(:final staticType?) => staticType.getDisplayString() == 'Never',
    _ => false,
  };

  /// How the code uses the value of an expression right where it is computed.
  String completion(AstNode node) {
    var value = node;
    while (true) {
      final parent = value.parent;
      if ((parent is PrefixedIdentifier && parent.identifier == value) ||
          (parent is PropertyAccess && parent.propertyName == value) ||
          parent is ParenthesizedExpression ||
          parent is AsExpression ||
          (parent is PostfixExpression && parent.operator.lexeme == '!')) {
        value = parent!;
        continue;
      }
      break;
    }
    final parent = value.parent;
    return switch (parent) {
      AwaitExpression() => 'awaited',
      ReturnStatement() => 'returned',
      ExpressionFunctionBody() => 'returned',
      ExpressionStatement() => 'discarded',
      CascadeExpression(:final cascadeSections)
          when cascadeSections.contains(value) =>
        'discarded',
      ForParts(:final updaters) when updaters.contains(value) => 'discarded',
      null => 'unknown',
      _ => 'captured',
    };
  }

  /// Visit the branches of control flow with the guards each one runs under. Returns whether the
  /// node was handled.
  bool branches(AstNode node) {
    switch (node) {
      case IfStatement(:final leftParenthesis, :final rightParenthesis):
        node.expression.accept(this);
        node.caseClause?.accept(this);
        guarded(
          guard(
            node.expression,
            'then',
            start: leftParenthesis.end,
            end: rightParenthesis.offset,
          ),
          node.thenStatement,
        );
        if (node.elseStatement case final otherwise?)
          guarded(guard(otherwise, 'else', tested: false), otherwise);
      case IfElement(:final leftParenthesis, :final rightParenthesis):
        node.expression.accept(this);
        node.caseClause?.accept(this);
        guarded(
          guard(
            node.expression,
            'then',
            start: leftParenthesis.end,
            end: rightParenthesis.offset,
          ),
          node.thenElement,
        );
        if (node.elseElement case final otherwise?)
          guarded(guard(otherwise, 'else', tested: false), otherwise);
      case ConditionalExpression():
        node.condition.accept(this);
        guarded(guard(node.condition, 'then'), node.thenExpression);
        guarded(
          guard(node.elseExpression, 'else', tested: false),
          node.elseExpression,
        );
      case ForStatement(:final forLoopParts, :final body):
        forLoopParts.accept(this);
        guarded(guard(node, 'loop', end: node.rightParenthesis.end), body);
      case ForElement(:final forLoopParts, :final body):
        forLoopParts.accept(this);
        guarded(guard(node, 'loop', end: node.rightParenthesis.end), body);
      case WhileStatement(:final condition, :final body):
        condition.accept(this);
        guarded(guard(node, 'loop', end: node.rightParenthesis.end), body);
      case DoStatement(:final condition, :final body):
        guarded(guard(node, 'loop', start: node.whileKeyword.offset), body);
        condition.accept(this);
      case SwitchStatement(:final expression, :final members):
        expression.accept(this);
        for (final member in members) {
          final (test, label) = switch (member) {
            SwitchCase(:final expression) => (expression, 'case'),
            SwitchPatternCase(:final guardedPattern) => (
              guardedPattern,
              defaults(guardedPattern) ? 'default' : 'case',
            ),
            _ => (null, 'default'),
          };
          test?.accept(this);
          final outer = guards;
          guards = [
            ...outer,
            guard(test ?? member, label, tested: label == 'case'),
          ];
          statements(member.statements);
          guards = outer;
        }
      case SwitchExpression(:final expression, :final cases):
        expression.accept(this);
        for (final item in cases) {
          final pattern = item.guardedPattern;
          pattern.accept(this);
          final label = defaults(pattern) ? 'default' : 'case';
          guarded(
            guard(pattern, label, tested: label == 'case'),
            item.expression,
          );
        }
      case TryStatement():
        node.body.accept(this);
        for (final clause in node.catchClauses)
          guarded(guard(clause, 'catch', tested: false), clause);
        node.finallyBlock?.accept(this);
      case BinaryExpression(:final operator, :final leftOperand)
          when const {'&&', '||', '??'}.contains(operator.lexeme):
        leftOperand.accept(this);
        guarded(
          guard(leftOperand, 'short-circuit-${operator.lexeme}'),
          node.rightOperand,
        );
      case AssignmentExpression(:final operator, :final leftHandSide)
          when operator.lexeme == '??=':
        leftHandSide.accept(this);
        guarded(guard(leftHandSide, 'short-circuit-??'), node.rightHandSide);
      case Block(:final statements):
        this.statements(statements);
      default:
        return false;
    }
    return true;
  }

  /// Whether a case matches every value, as `_` or `default` does.
  bool defaults(GuardedPattern pattern) =>
      pattern.whenClause == null && pattern.pattern is WildcardPattern;

  @override
  void visitNode(AstNode node) {
    switch (node) {
      case Annotation():
        // Annotations are recorded on their declarations, not as calls.
        return;
      case FunctionExpression() when node.parent is! FunctionDeclaration:
        final element = node.declaredFragment?.element;
        final id = element == null
            ? null
            : '${stack.lastOrNull ?? ''}@${node.offset}';
        if (id == null) break;
        final receiver = receivers[node];
        // A closure runs under the guards where it is passed, and for each element when the call
        // receiving it iterates. One passed to a constructor is a callback the new object keeps
        // and runs later, so the guards around its registration do not hold when it runs.
        final callback =
            receiver != null &&
            recorder.calls[receiver.$1]['kind'] == 'constructor';
        // A list's item builder is a callback too, run once for each item.
        final builder = switch (receiver) {
          (final index, final parameter) => switch (targets[index]) {
            (final target, final call) when buildsEachItem(target, parameter) =>
              guard(call, 'loop'),
            _ => null,
          },
          null => null,
        };
        final conditions = [
          if (!callback) ...guards,
          if (receiver != null) ?loops[receiver.$1],
          ?builder,
        ];
        recorder.declarations.add({
          'id': id,
          'name': '<closure>',
          'kind': 'closure',
          if (stack.isNotEmpty) 'parent': stack.last,
          if (receiver != null) 'call': receiver.$1,
          if (receiver != null) 'parameter': receiver.$2,
          if (conditions.isNotEmpty) 'conditions': conditions,
          ...span(node),
        });
        return enter(id, node);
      case VariableDeclaration(:final initializer?, :final declaredFragment?)
          when declaredFragment.element is LocalVariableElement && node.isFinal:
        localInitializers[declaredFragment.element] = initializer;
      case EnumConstantDeclaration(:final declaredFragment?):
        return enumConstant(node, declaredFragment.element);
      case Declaration():
        if (declaration(node) case final id?) {
          stack.add(id);
          if (node is ConstructorDeclaration) {
            implicitSuper(node);
            // A redirecting factory, as `factory Shape.square() = Square;`, calls the constructor it
            // names.
            if (node.redirectedConstructor case final target?)
              call(target, target.element, 'constructor', null);
          }
          stack.removeLast();
          return enter(id, node);
        }
      case MethodInvocation():
        call(
          node,
          node.methodName.element,
          'call',
          node.argumentList,
          node.methodName.offset,
        );
      case FunctionExpressionInvocation():
        call(node, node.element, 'call', node.argumentList);
      case InstanceCreationExpression():
        call(
          node,
          node.constructorName.element,
          'constructor',
          node.argumentList,
        );
      case SuperConstructorInvocation():
        call(node, node.element, 'constructor', node.argumentList);
      case RedirectingConstructorInvocation():
        call(node, node.element, 'constructor', node.argumentList);
      case SimpleIdentifier():
        reference(node);
      case ConstructorReference(:final constructorName):
        // A constructor torn off, as `parse(Item.fromJson)`, is called by whoever receives it.
        call(node, constructorName.element, 'reference', null);
      case IndexExpression(:final element?):
        call(node, element, 'call', null);
      case CompoundAssignmentExpression(:final writeElement)
          when writeElement is SetterElement:
        // An assignment, `+=`, or `++` calls the setter it writes, which the analyzer keeps on the
        // assignment rather than on the name written to.
        call(node, writeElement, 'set', null);
        if (branches(node)) return;
      case PatternField(:final element?) when element is GetterElement:
        // An object pattern reads the getter its field names, also as `:final name`.
        call(node, element, 'get', null);
      default:
        if (branches(node)) return;
    }
    node.visitChildren(this);
  }

  /// Initializers of enums' `values`, by the enum, which read each of its values.
  final enumValues = <Element, String>{};

  /// An enum value is a static field whose initializer calls the enum's constructor with the
  /// arguments written after its name, as `information('information')` does, when the value is
  /// first read. Reading the enum's `values` reads every value.
  void enumConstant(EnumConstantDeclaration node, FieldElement field) {
    final owner = field.enclosingElement;
    final id = 'init:${identity(owner) ?? ''}.${field.name ?? ''}';
    final offset = node.name.offset;
    recorder.declarations.add({
      'id': id,
      'name': field.name ?? '',
      'kind': 'initializer',
      'owner': identity(owner),
      'property': identity(field.getter),
      'static': true,
      'returns': type(field.type),
      'annotations': annotations(field),
      ...span(node, offset),
    });
    final outer = guards;
    guards = [];
    stack.add(id);
    call(
      node,
      node.constructorElement,
      'constructor',
      node.arguments?.argumentList,
      offset,
    );
    node.visitChildren(this);
    stack.removeLast();
    final values = enumValues.putIfAbsent(owner, () {
      final getter = owner is InterfaceElement
          ? owner.getField('values')?.getter
          : null;
      final valuesId = 'init:${identity(owner) ?? ''}.values';
      recorder.declarations.add({
        'id': valuesId,
        'name': 'values',
        'kind': 'initializer',
        'generated': true,
        'owner': identity(owner),
        'property': identity(getter),
        'static': true,
        ...span(node.parent ?? node, owner.firstFragment.nameOffset),
      });
      return valuesId;
    });
    stack.add(values);
    call(node, field.getter, 'get', null, offset);
    stack.removeLast();
    guards = outer;
  }

  /// A constructor that writes no `super(…)` or `this(…)` initializer still calls its superclass's
  /// constructor.
  void implicitSuper(ConstructorDeclaration node) {
    if (node.initializers.any(
      (initializer) =>
          initializer is SuperConstructorInvocation ||
          initializer is RedirectingConstructorInvocation,
    ))
      return;
    final called = node.declaredFragment?.element.superConstructor;
    if (called == null || called.enclosingElement.library.isDartCore) return;
    call(node, called, 'constructor', null, node.offset);
  }

  /// Record a declaration with an executable body and return its identity.
  String? declaration(Declaration node) {
    final fragment = node.declaredFragment;
    final element = fragment?.element;
    if (element == null) return null;
    switch (element) {
      case InterfaceElement() || ExtensionElement() || ExtensionTypeElement():
        recordClass(node, element as InstanceElement);
        return null;
      case LocalVariableElement():
        return null;
      case TopLevelVariableElement() || FieldElement():
        final variable = element as PropertyInducingElement;
        if (node is! VariableDeclaration || node.initializer == null)
          return null;
        final id =
            'init:${identity(variable.enclosingElement) ?? ''}.${variable.name ?? ''}';
        final constant = variable.isConst
            ? render(variable.computeConstantValue(), 0)
            : null;
        recorder.declarations.add({
          'id': id,
          'name': variable.name ?? '',
          'kind': 'initializer',
          if (variable.enclosingElement is InstanceElement)
            'owner': identity(variable.enclosingElement),
          'property': identity(variable.getter),
          if (variable.isStatic || variable is TopLevelVariableElement)
            'static': true,
          if (constant != null) 'constant': constant,
          'returns': type(variable.type),
          'annotations': annotations(variable),
          ...span(node, fragment!.nameOffset ?? node.offset),
        });
        return id;
      case ExecutableElement():
        final id = identity(element);
        if (id == null) return null;
        final enclosing = element.enclosingElement;
        recorder.declarations.add({
          'id': id,
          'name': element.name ?? '',
          'kind': switch (element) {
            ConstructorElement() => 'constructor',
            GetterElement() => 'getter',
            SetterElement() => 'setter',
            MethodElement() => 'method',
            _ => 'function',
          },
          if (enclosing is InstanceElement) 'owner': identity(enclosing),
          if (enclosing is ExecutableElement || element is LocalFunctionElement)
            'parent': stack.lastOrNull,
          if (element.isAbstract) 'abstract': true,
          if (element.isStatic) 'static': true,
          if (element is ConstructorElement && element.isFactory)
            'factory': true,
          if (node is ConstructorDeclaration && emptyConstructor(node))
            'empty': true,
          'overrides': overrides(element),
          'returns': type(element.returnType),
          'annotations': annotations(element),
          ...span(node, fragment!.nameOffset ?? node.offset),
        });
        return id;
      default:
        return null;
    }
  }

  /// Whether a constructor takes nothing and does nothing, as the private `const Util._();` that a
  /// class of static members declares so that no instance is made.
  bool emptyConstructor(ConstructorDeclaration node) =>
      node.factoryKeyword == null &&
      node.redirectedConstructor == null &&
      node.initializers.isEmpty &&
      node.parameters.parameters.isEmpty &&
      switch (node.body) {
        EmptyFunctionBody() => true,
        BlockFunctionBody(:final block) => block.statements.isEmpty,
        _ => false,
      };

  void recordClass(Declaration node, InstanceElement element) {
    recorder.classes.add({
      'id': identity(element),
      'name': element.name ?? '',
      'kind': switch (element) {
        MixinElement() => 'mixin',
        EnumElement() => 'enum',
        ClassElement() => element.isAbstract ? 'abstract class' : 'class',
        ExtensionElement() => 'extension',
        ExtensionTypeElement() => 'extension type',
        _ => 'class',
      },
      'supertypes': [
        if (element is InterfaceElement)
          for (final supertype in element.allSupertypes)
            identity(supertype.element),
        if (element is ExtensionElement &&
            element.extendedType is InterfaceType)
          identity((element.extendedType as InterfaceType).element),
      ],
      'annotations': annotations(element),
      ...span(node, element.firstFragment.nameOffset ?? node.offset),
    });
  }

  /// Members of supertypes that an instance member overrides.
  List<String> overrides(ExecutableElement element) {
    final enclosing = element.enclosingElement;
    final name = element.name;
    if (enclosing is! InterfaceElement || name == null || element.isStatic)
      return const [];
    if (element is ConstructorElement) return const [];
    return [
      for (final supertype in enclosing.allSupertypes)
        if (switch (element) {
              GetterElement() => supertype.getGetter(name),
              SetterElement() => supertype.getSetter(name),
              _ => supertype.getMethod(name),
            }
            case final overridden?)
          if (identity(overridden) case final id?) id,
    ];
  }

  /// A static type with the identities of the classes it mentions.
  Map<String, Object?> type(DartType type) {
    final mentioned = <String>{};
    void visit(DartType type) {
      if (type is InterfaceType) {
        if (identity(type.element) case final id?) mentioned.add(id);
        type.typeArguments.forEach(visit);
      } else if (type is FunctionType) {
        visit(type.returnType);
      }
    }

    visit(type);
    return {'display': type.getDisplayString(), 'mentions': mentioned.toList()};
  }

  List<Map<String, Object?>> annotations(Element element) => [
    for (final annotation in element.metadata.annotations)
      {
        'type': switch (annotation.element) {
          ConstructorElement(:final enclosingElement) => identity(
            enclosingElement,
          ),
          GetterElement(:final returnType) when returnType is InterfaceType =>
            identity(returnType.element),
          final other => identity(other),
        },
        if (render(annotation.computeConstantValue(), 0) case final value?)
          'value': value,
      },
  ];

  void call(
    AstNode node,
    Element? target,
    String kind,
    ArgumentList? arguments, [
    int? offset,
  ]) {
    final id = identity(target);
    if (id == null || stack.isEmpty) return;
    final index = recorder.calls.length;
    callsByNode[node] = index;
    final location = target?.baseElement.firstFragment.libraryFragment;
    final enclosing = target?.enclosingElement;
    if (iterates(target)) loops[index] = guard(node, 'loop');
    targets[index] = (target, node);
    recorder.calls.add({
      'id': index,
      'from': stack.last,
      'target': id,
      'name': target?.name ?? '',
      if (enclosing is InstanceElement) 'owner': identity(enclosing),
      'library': target?.library == null ? null : libraryId(target?.library),
      'kind': kind,
      'targetPath': location?.source.fullName,
      if (location != null &&
          recorder.relative(location.source.fullName) !=
              location.source.fullName)
        'targetFile': recorder.relative(location.source.fullName),
      if (node is Expression && node.staticType != null)
        'type': type(node.staticType!),
      'arguments': [
        for (final (position, argument)
            in (arguments?.arguments ?? const <Argument>[]).indexed)
          this.argument(argument, position, index),
      ],
      'completion': completion(node),
      if (guards.isNotEmpty) 'conditions': [...guards],
      ...span(node, offset),
    });
  }

  /// One argument: its parameter, static type, literal value, string template, the enclosing
  /// function's parameter it passes on, the call it is, and what it references.
  Map<String, Object?> argument(Argument argument, int position, int call) {
    final written = argument.argumentExpression;
    // A final local variable stands for the value it was initialized with.
    final expression = switch (written) {
      SimpleIdentifier(:final element?) =>
        localInitializers[element] ?? written,
      _ => written,
    };
    final name =
        argument.correspondingParameter?.name ??
        (argument is NamedArgument ? argument.name.lexeme : '$position');
    if (expression is FunctionExpression) receivers[expression] = (call, name);
    final value = switch (expression) {
      SimpleStringLiteral(:final value) => value,
      IntegerLiteral(:final value) => value,
      BooleanLiteral(:final value) => value,
      _ => null,
    };
    final referenced = switch (expression) {
      Identifier(:final element) => identity(element),
      PropertyAccess(:final propertyName) => identity(propertyName.element),
      _ => null,
    };
    final recorded = {
      'name': name,
      if (expression.staticType != null)
        'type': expression.staticType!.getDisplayString(),
      if (value != null) 'value': value,
      if (template(expression) case final parts?) 'template': parts,
      if (parameterOf(expression) case final parameter?) 'parameter': parameter,
      if (expression is FunctionExpression) 'closure': true,
      if (referenced != null) 'references': [referenced],
    };
    if (expression is InvocationExpression ||
        expression is InstanceCreationExpression) {
      pendingArguments.add((recorded, expression));
    }
    return recorded;
  }

  /// The parameter of the enclosing function that an expression reads unchanged.
  String? parameterOf(Expression expression) => switch (expression) {
    SimpleIdentifier(:final element) when element is FormalParameterElement =>
      element.name,
    _ => null,
  };

  /// The parts of a string interpolation: literal text, a parameter of the enclosing function, or
  /// any other expression as a dynamic part.
  List<Map<String, Object?>>? template(Expression expression) {
    if (expression is! StringInterpolation) return null;
    return [
      for (final element in expression.elements)
        // Interpolations hold empty text between adjacent expressions and at their ends.
        if (element is! InterpolationString || element.value.isNotEmpty)
          switch (element) {
            InterpolationString(:final value) => {'text': value},
            InterpolationExpression(:final expression) => switch (parameterOf(
              expression,
            )) {
              final parameter? => {'parameter': parameter},
              null => {'dynamic': true},
            },
          },
    ];
  }

  /// A read of a getter or variable, or a tear-off of a function, that is not itself a call.
  void reference(SimpleIdentifier node) {
    final parent = node.parent;
    if (parent is MethodInvocation && parent.methodName == node) return;
    if (parent is ConstructorName || parent is NamedType || parent is Label)
      return;
    if (node.inDeclarationContext()) return;
    final element = node.element;
    switch (element) {
      case GetterElement():
        call(node, element, 'get', null);
      case SetterElement():
        call(node, element, 'set', null);
      case TopLevelFunctionElement() ||
          MethodElement() ||
          LocalFunctionElement():
        if (parent is FunctionExpressionInvocation && parent.function == node)
          return;
        call(node, element, 'reference', null);
      default:
    }
  }
}

/// Render a constant value as JSON: literals as themselves, objects as their type and fields.
Object? render(DartObject? object, int depth) {
  if (object == null || object.isNull || depth > constantDepth) return null;
  if (object.toStringValue() case final value?) return value;
  if (object.toBoolValue() case final value?) return value;
  if (object.toIntValue() case final value?) return value;
  // JSON has no infinities or NaN.
  if (object.toDoubleValue() case final value?)
    return value.isFinite ? value : value.toString();
  if (object.toListValue() case final values?) {
    return [for (final value in values) render(value, depth + 1)];
  }
  if (object.toSetValue() case final values?) {
    return [for (final value in values) render(value, depth + 1)];
  }
  if (object.toMapValue() case final entries?) {
    return {
      'entries': [
        for (final MapEntry(:key, :value) in entries.entries)
          [render(key, depth + 1), render(value, depth + 1)],
      ],
    };
  }
  final type = object.type;
  if (type is! InterfaceType) return null;
  final element = type.element;
  if (element is EnumElement) {
    return {'type': identity(element), 'enum': object.variable?.name};
  }
  final fields = <String, Object?>{};
  // Inherited fields hang off the object's superclass part.
  for (
    DartObject? part = object;
    part != null;
    part = part.getField('(super)')
  ) {
    final declaring = part.type;
    if (declaring is! InterfaceType) break;
    for (final field in declaring.element.fields) {
      final name = field.name;
      if (field.isStatic || name == null || fields.containsKey(name)) continue;
      final value = part.getField(name);
      if (value != null) fields[name] = render(value, depth + 1);
    }
  }
  return {'type': identity(element), 'fields': fields};
}
