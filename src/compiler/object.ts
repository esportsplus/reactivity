import { ts } from '@esportsplus/typescript';
import { code, uid } from '@esportsplus/typescript/compiler';
import type { ReplacementIntent, Text } from '@esportsplus/typescript/compiler';
import { kindOf } from './bindings';
import { NAMESPACE, TYPES } from './constants';
import type { Bindings, IsReactiveCall } from './types';


interface AnalyzedProperty {
    isStatic: boolean;
    key: string;
    // The property itself when it is a shorthand, whose value is the binding it names
    shorthand?: ts.ShorthandPropertyAssignment;
    type: TYPES;
    value: ts.Expression;
}

type ObjectTransformResult = {
    prepend: string[];
    replacements: ReplacementIntent[];
}

interface ReactiveObjectCall {
    classname: string;
    node: ts.CallExpression;
    properties: AnalyzedProperty[];
    // Whether the call names a shorthand, which compiles only when every property is proven a plain signal. The runtime
    // decides what a property is by the value it holds, and disposes the object with the effect that made it, which
    // empties an array and stops a computed; a class does neither, and only for signals is there nothing to tell apart.
    shorthand: boolean;
    typehint: string | null;
    varname: string | null;
}

interface VisitContext {
    calls: ReactiveObjectCall[];
    isReactiveCall: IsReactiveCall;
    sourceFile: ts.SourceFile;
    typed: AnalyzedProperty[];
}


// Keys a class body cannot declare as a private field, or would take from the object's own members
const RESERVED = new Set(['__proto__', 'constructor', 'dispose', 'disposers']);


// Syntax decides every property except a non-literal value, recorded in `typed` as a signal until
// its type says whether it is an array
function analyzeProperty(prop: ts.ObjectLiteralElementLike, typed: AnalyzedProperty[]): AnalyzedProperty | null {
    if (ts.isShorthandPropertyAssignment(prop)) {
        let name = prop.name as ts.Identifier;

        if (prop.objectAssignmentInitializer || RESERVED.has(name.text)) {
            return null;
        }

        let property: AnalyzedProperty = { isStatic: false, key: name.text, shorthand: prop, type: TYPES.Signal, value: name };

        typed.push(property);

        return property;
    }

    if (!ts.isPropertyAssignment(prop)) {
        return null;
    }

    let key: string;

    if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
        key = prop.name.text;
    }
    else {
        return null;
    }

    let unwrapped = prop.initializer,
        value = unwrapped;

    while (ts.isAsExpression(unwrapped) || ts.isTypeAssertion(unwrapped) || ts.isParenthesizedExpression(unwrapped)) {
        unwrapped = unwrapped.expression;
    }

    if (ts.isAsExpression(value) || ts.isTypeAssertion(value)) {
        let type = (value as ts.AsExpression).type;

        if (
            ts.isArrayTypeNode(type) ||
            (
                ts.isTypeReferenceNode(type) &&
                ts.isIdentifier(type.typeName) &&
                type.typeName.text === 'Array'
            )
        ) {
            return { isStatic: false, key, type: TYPES.Array, value };
        }
    }

    if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
        return { isStatic: false, key, type: TYPES.Computed, value };
    }

    if (ts.isArrayLiteralExpression(unwrapped)) {
        let elements = unwrapped.elements,
            isStatic = value === unwrapped;

        for (let i = 0, n = elements.length; i < n; i++) {
            if (isStatic && !isStaticValue(elements[i])) {
                isStatic = false;
            }
        }

        return { isStatic, key, type: TYPES.Array, value };
    }

    let property: AnalyzedProperty = {
            isStatic: isStaticValue(value),
            key,
            type: TYPES.Signal,
            value
        };

    if (!isStaticValue(unwrapped)) {
        typed.push(property);
    }

    return property;
}

function buildClassCode(classname: string, properties: AnalyzedProperty[], sourceFile: ts.SourceFile, typehint: string | null): string {
    let accessors: string[] = [],
        body: string[] = [],
        constraint: string[] = [],
        fields: string[] = [],
        generics: string[] = [],
        parameters: string[] = [],
        setters = 0;

    for (let i = 0, n = properties.length; i < n; i++) {
        let { isStatic, key, type, value: initializer } = properties[i],
            generic = typehint ? `T['${key}']` : `T${parameters.length}`,
            parameter = `_p${parameters.length}`;

        // When typehint is present, treat signal properties as non-static to preserve types
        if (typehint && type === TYPES.Signal) {
            constraint.push(`'${key}'?: unknown`);
            isStatic = false;
        }

        if (type === TYPES.Signal) {
            let value = `_v${setters++}`;

            if (isStatic) {
                accessors.push(`
                    get ${key}() {
                        return ${NAMESPACE}.read(this.#${key});
                    }
                    set ${key}(${value}) {
                        ${NAMESPACE}.write(this.#${key}, ${value});
                    }
                `);
                // A static value is a literal, which no plugin rewrites, so its source is the output
                fields.push(`#${key} = this[${NAMESPACE}.SIGNAL](${initializer.getText(sourceFile)});`);
            }
            else {
                accessors.push(`
                    get ${key}() {
                        return ${NAMESPACE}.read(this.#${key}) as ${generic};
                    }
                    set ${key}(${value}) {
                        ${NAMESPACE}.write(this.#${key}, ${value});
                    }
                `);
                body.push(`this.#${key} = this[${NAMESPACE}.SIGNAL](${parameter});`);
                fields.push(`#${key};`);

                if (!typehint) {
                    generics.push(generic);
                }

                parameters.push(`${parameter}: ${generic}`);
            }
        }
        else if (type === TYPES.Array) {
            if (typehint) {
                constraint.push(`'${key}'?: unknown[]`);
            }

            accessors.push(`
                get ${key}() {
                    return this.#${key};
                }
            `);
            body.push(`this.#${key} = this[${NAMESPACE}.REACTIVE_ARRAY](${parameter});`);
            fields.push(`#${key};`);

            if (!typehint) {
                generics.push(`${generic} extends unknown[]`);
            }

            parameters.push(`${parameter}: ${generic}`);
        }
        else if (type === TYPES.Computed) {
            if (typehint) {
                constraint.push(`'${key}'?: unknown`);
            }

            accessors.push(`
                get ${key}() {
                    return ${NAMESPACE}.read(this.#${key});
                }
            `);
            body.push(`this.#${key} = this[${NAMESPACE}.COMPUTED](${parameter});`);
            fields.push(`#${key};`);

            if (!typehint) {
                generics.push(`${generic} extends ${NAMESPACE}.Computed<ReturnType<${generic}>>['fn']`);
            }

            parameters.push(`${parameter}: ${generic}`);
        }
    }

    return code`
        class ${classname}${
            typehint
                ? `<T extends { ${constraint.join(', ')} }>`
                : generics.length !== 0 && `<${generics.join(', ')}>`
        } extends ${NAMESPACE}.ReactiveObject<any> {
            ${fields.join('\n')}

            constructor(${parameters.join(', ')}) {
                super(null);
                ${body.join('\n')}
            }

            ${accessors.join('\n')}
        }
    `;
}

// The source the constructor takes for a property. A read of a reactive binding rewrites a shorthand into `key: value`,
// and the argument is that value.
function argument({ key, shorthand, value }: AnalyzedProperty, text: Text): string {
    if (!shorthand) {
        return text(value);
    }

    let composed = text(shorthand);

    return composed === key ? key : composed.slice(composed.indexOf(':') + 1).trim();
}

function isStaticValue(node: ts.Node): boolean {
    return ts.isNumericLiteral(node) ||
        ts.isStringLiteral(node) ||
        node.kind === ts.SyntaxKind.TrueKeyword ||
        node.kind === ts.SyntaxKind.FalseKeyword ||
        node.kind === ts.SyntaxKind.NullKeyword ||
        node.kind === ts.SyntaxKind.UndefinedKeyword ||
        (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand));
}

function visit(ctx: VisitContext, node: ts.Node): void {
    if (ctx.isReactiveCall(node)) {
        let arg = node.arguments[0];

        if (arg && ts.isObjectLiteralExpression(arg)) {
            let properties: AnalyzedProperty[] = [],
                props = arg.properties,
                varname = node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
                    ? node.parent.name.text
                    : null;

            for (let i = 0, n = props.length; i < n; i++) {
                let prop = props[i];

                if (ts.isSpreadAssignment(prop)) {
                    node.forEachChild(n => visit(ctx, n));
                    return;
                }

                let analyzed = analyzeProperty(prop, ctx.typed);

                if (!analyzed) {
                    node.forEachChild(n => visit(ctx, n));
                    return;
                }

                properties.push(analyzed);
            }

            ctx.calls.push({
                classname: uid('ReactiveObject'),
                node,
                properties,
                shorthand: properties.some(property => property.shorthand !== undefined),
                typehint: node.typeArguments?.[0]?.getText(ctx.sourceFile) ?? null,
                varname
            });
        }
    }

    node.forEachChild(n => visit(ctx, n));
}


export default async (sourceFile: ts.SourceFile, bindings: Bindings, isReactiveCall: IsReactiveCall): Promise<ObjectTransformResult> => {
    let ctx: VisitContext = {
            calls: [],
            isReactiveCall,
            sourceFile,
            typed: []
        };

    visit(ctx, sourceFile);

    // A non-literal array is typed Reactive<T[]> on the object, so it must become a ReactiveArray
    // exactly like a literal one; every such value in the file is typed in one request
    if (ctx.typed.length > 0) {
        let types = await bindings.checker.getTypeAtLocation(ctx.typed.map(property => property.value)),
            arrays = await Promise.all(types.map(async (type) => !!type && (await bindings.checker.isArrayType(type) || await bindings.checker.isTupleType(type)))),
            strict = new Set(ctx.calls.filter(call => call.shorthand).flatMap(call => call.properties)),
            kinds = await Promise.all(types.map(async (type, i) => type && strict.has(ctx.typed[i]) ? kindOf(bindings.checker, type) : null)),
            unproven = new Set<AnalyzedProperty>();

        for (let i = 0, n = ctx.typed.length; i < n; i++) {
            if (arrays[i]) {
                ctx.typed[i].isStatic = false;
                ctx.typed[i].type = TYPES.Array;
            }

            if (strict.has(ctx.typed[i]) && kinds[i] !== TYPES.Signal) {
                unproven.add(ctx.typed[i]);
            }
        }

        // Left to the runtime, like a spread
        ctx.calls = ctx.calls.filter(call => !call.shorthand || call.properties.every(property => property.type === TYPES.Signal && !unproven.has(property)));
    }

    let prepend: string[] = [],
        replacements: ReplacementIntent[] = [];

    for (let i = 0, n = ctx.calls.length; i < n; i++) {
        let call = ctx.calls[i],
            typehint = call.typehint;

        prepend.push(buildClassCode(call.classname, call.properties, sourceFile, typehint));
        replacements.push({
            generate: (_sourceFile, text) => {
                // Every property but a static signal (baked into its field) is a constructor parameter
                let args = call.properties
                    .filter(({ isStatic, type }) => typehint || !isStatic || type !== TYPES.Signal)
                    .map(p => argument(p, text))
                    .join(', ');

                return typehint
                    ? ` new ${call.classname}<${typehint}>(${args})`
                    : ` new ${call.classname}(${args})`;
            },
            node: call.node,
        });
    }

    return { prepend, replacements };
};
