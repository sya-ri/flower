"""Optional sqlalchemy evidence rules over the shared Python syntax context."""
import ast
import re
from types import SimpleNamespace

def create_rule(c):
    """Build an isolated rule instance for one captured analysis pass."""
    result, files, modules, trees = (c.result, c.files, c.modules, c.trees)
    classes, bindings, functions = (c.classes, c.bindings, c.functions)
    qualified, value, symbol = (c.qualified, c.value, c.symbol)
    add_node, edge, span = (c.add_node, c.edge, c.span)
    tables = {}

    def prepare():
        """Register explicit SQLAlchemy table names from source model declarations."""
        for identity, (path, declaration) in classes.items():
            for field in declaration.body:
                if isinstance(field, ast.Assign) and any((isinstance(target, ast.Name) and target.id == '__tablename__' for target in field.targets)):
                    name = value(path, field.value)
                    if name:
                        tables[identity] = add_node(path, declaration, 'store', name, runtime='database', layer='data', properties={'storage': 'table', 'extractor': 'sqlalchemy-table'})

    def call(path, node, owner):
        """Connect SQLAlchemy query constructors to statically known model tables."""
        name = qualified(path, node.func)
        if name in ('sqlalchemy.select', 'sqlalchemy.insert', 'sqlalchemy.update', 'sqlalchemy.delete') and node.args:
            resource = tables.get(qualified(path, node.args[0]))
            if resource:
                edge(owner(), resource, path, node, 'read' if name == 'sqlalchemy.select' else 'write', 'sqlalchemy-model-reference', 'inferred')
                return True
        return False
    return SimpleNamespace(prepare=prepare, call=call)
